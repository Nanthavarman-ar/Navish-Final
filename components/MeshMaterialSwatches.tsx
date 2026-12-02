import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Scene, Mesh, AbstractMesh, Material, MultiMaterial, MeshBuilder, StandardMaterial, PBRMaterial, DynamicTexture, Texture, BaseTexture, Color3, Vector3, PointerEventTypes, VertexBuffer } from '@babylonjs/core';
import { AdvancedDynamicTexture, Rectangle, StackPanel, Image as GuiImage } from '@babylonjs/gui';
import { X, Trash2, Plus, Upload } from 'lucide-react';
import { Button } from './ui/button';
import { showToast } from './utils/toast';
import { usePanelStack } from '../hooks/usePanelStack';
import type { MaterialManager } from './MaterialManager';
import type { MaterialPreset } from './interfaces/MaterialInterfaces';
import { loadSceneEdits, savePartialFeatureState, type SavedSwatchMarker, type SavedSwatchOption } from './utils/sceneEditsPersistence';
import { resolveMeshRef } from './BabylonWorkspace/meshSceneHandlers';
import { attachToModelSpace, toModelSpace } from './utils/xrModelSpace';
import { registerSwatchHistoryOps } from './utils/historyBridge';

interface MeshMaterialSwatchesProps {
  scene: Scene;
  materialManager: MaterialManager;
  roomId: string;
  onClose: () => void;
  // Same "stays mounted, visibility toggled via this prop" pattern as AnnotationTool/
  // HotspotNavigation (see their own comments) - the markers must stay clickable for any
  // viewer regardless of whether the admin's own panel is open.
  visible?: boolean;
}

// Reuse the persisted shape directly (see sceneEditsPersistence.ts) - markers are saved
// server-side under the model's own scene-edits record, the same one mesh position/home
// view/floor plans already use, so any client opening this model sees exactly what the
// admin configured, not just whichever browser placed them. localStorage was the first
// cut of this feature; it never left the browser that created it, which defeated the
// point of "admin sets it up, client picks from it" entirely.
type SwatchOption = SavedSwatchOption;
type SwatchMarker = SavedSwatchMarker;

// Longest side an uploaded texture is downscaled to before being embedded as a data URL
// in the shared scene-edits record - keeps a handful of markers' worth of textures from
// bloating a record that also carries every mesh's position/rotation/scale for the whole
// model. Tiling repetition (see applyTextureOption) means detail beyond typical on-screen
// tile size is wasted anyway.
const MAX_TEXTURE_DIMENSION = 512;

// Moved to meshSceneHandlers.ts (as resolveMeshRef, imported below) so InteractiveFixtures
// can share the exact same mesh-disambiguation logic instead of keeping its own copy.

// Same enumeration MaterialEditor.tsx's own "Materials" list uses (scene.materials plus
// MultiMaterial's subMaterials, deduped) - the actual materials already on the loaded
// model (e.g. "groundMaterial", "boxMaterial"), which is what an admin pinning a swatch
// almost always means, rather than a generic named preset that may not match this
// model's real look at all.
function getSceneMaterials(scene: Scene): Material[] {
  const plain = scene.materials;
  const sub = scene.multiMaterials.flatMap((mm: MultiMaterial) => mm.subMaterials.filter((m): m is Material => !!m));
  const seen = new Set<Material>();
  return [...plain, ...sub].filter((mat) => {
    if (seen.has(mat)) return false;
    seen.add(mat);
    return true;
  });
}

// Bakes the material's actual alpha into the swatch preview so a translucent material
// (glass presets like Clear/Tinted Glass, or an actual glass material already in the
// scene) visibly looks faded/see-through in the picker and in the applied-options list -
// previously every preview showed as a fully solid color regardless of alpha, so picking
// one of those for an ordinary opaque surface (a fence, a wall) made it look "invisible"
// with no warning at all beforehand.
function materialPreviewColor(mat: Material): string {
  const anyMat = mat as any;
  const c = anyMat.albedoColor || anyMat.diffuseColor;
  const alpha = typeof anyMat.alpha === 'number' ? anyMat.alpha : 1;
  if (c) return `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${alpha})`;
  return '#5e5e5f';
}

// The baked image a Blender-baked (unlit) material shows - v4/v5 bakes put it in albedo,
// legacy bakes in emissive. null for an ordinary lit material.
function bakedImageOf(material: Material | null | undefined): BaseTexture | null {
  if (!(material instanceof PBRMaterial) || !material.unlit) return null;
  return material.albedoTexture || material.emissiveTexture || null;
}

// Average luminance of a texture's stored (sRGB) values - the same values the lightmap
// multiply sees - read from a small mip so it's cheap. null if the texture can't be read
// back (not loaded yet, compressed, cross-origin...).
async function averageLuminance(texture: BaseTexture): Promise<number | null> {
  try {
    const size = texture.getSize().width || 256;
    const lod = Math.max(0, Math.floor(Math.log2(size / 16)));
    const data = (await texture.readPixels(0, lod)) as Uint8Array | Float32Array | null;
    if (!data || data.length < 4) return null;
    const isFloat = data instanceof Float32Array;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const n = (v: number) => (isFloat ? v : v / 255);
      sum += 0.2126 * n(data[i]) + 0.7152 * n(data[i + 1]) + 0.0722 * n(data[i + 2]);
      count++;
    }
    return count ? sum / count : null;
  } catch {
    return null;
  }
}

/**
 * Makes a freshly applied swatch material visible under the scene's actual lighting.
 *
 * Reported: "some colours come out black". On a Blender-baked model (unlit materials,
 * Baked Lighting Mode) the workspace deliberately zeroes the hemispheric light and turns
 * the sun's diffuse/specular black every frame, and there's no environment texture - so a
 * normal LIT PBR material put on by the swatcher received no light at all and rendered
 * solid black. Here such a material is made unlit as well, with the mesh's old baked
 * image kept as a lightmap (colour x baked light and shadow), its level normalised by the
 * bake's average brightness so a dark original surface doesn't darken the new colour.
 *
 * On ordinary lit scenes without an environment map, a fully metallic preset (Gold, Silver,
 * Copper) has nothing to reflect and renders near-black too, so metallic is capped there.
 */
function adaptSwatchMaterial(scene: Scene, mesh: AbstractMesh, bakedImage: BaseTexture | null): void {
  const material = mesh.material;
  if (!(material instanceof PBRMaterial)) return;

  if (bakedImage) {
    const lightmap = bakedImage.clone() as BaseTexture | null;
    material.unlit = true;
    if (lightmap) {
      material.lightmapTexture = lightmap;
      material.useLightmapAsShadowmap = true;
      lightmap.level = 1.3;
      averageLuminance(bakedImage).then((avg) => {
        if (avg && avg > 1e-4) lightmap.level = Math.min(3, Math.max(1, 0.6 / avg));
      });
    }
    // Same flag every other baked material carries, so toggling Baked Lighting Mode off
    // later leaves this one unlit too (applyBakedLightingState reads it).
    material.metadata = { ...(material.metadata || {}), authoredUnlit: true };
    return;
  }

  if (!scene.environmentTexture && material.metallic !== null && material.metallic !== undefined && material.metallic > 0.2) {
    material.metallic = 0.2;
  }
}

function hexToRgba(hex: string, alpha: number): string {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) return hex;
  const [, r, g, b] = match;
  return `rgba(${parseInt(r, 16)}, ${parseInt(g, 16)}, ${parseInt(b, 16)}, ${alpha})`;
}

function downscaleImageFile(file: File, maxDimension: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const img = new window.Image();
      img.onerror = () => reject(new Error('Could not read image file'));
      img.onload = () => {
        const scale = Math.min(1, maxDimension / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('Could not create canvas context')); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result as string;
    };
    reader.readAsDataURL(file);
  });
}

const MeshMaterialSwatches: React.FC<MeshMaterialSwatchesProps> = ({ scene, materialManager, roomId, onClose, visible = true }) => {
  const { ref: panelRef, style: panelStyle } = usePanelStack('bottom-right');
  const [markers, setMarkers] = useState<SwatchMarker[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isPlacing, setIsPlacing] = useState(false);
  const [draftMarker, setDraftMarker] = useState<{ meshId: string; meshName: string; position: Vector3 } | null>(null);
  const [draftOptions, setDraftOptions] = useState<SwatchOption[]>([]);
  const [expandedMarkerId, setExpandedMarkerId] = useState<string | null>(null);
  const [openPopupMarkerId, setOpenPopupMarkerId] = useState<string | null>(null);
  const markerMeshesRef = useRef<Map<string, Mesh>>(new Map());
  // Mirror of the marker list for the undo/redo operations below, which run after a render
  // and must read the latest saved list rather than the one from their own closure.
  const markersRef = useRef<SwatchMarker[]>([]);
  useEffect(() => { markersRef.current = markers; }, [markers]);
  // A mutable snapshot, refreshed after each addCustomPreset call below - the "existing
  // material slots" reuse row needs to reflect a texture just uploaded and registered
  // within this same session, not only the ~14 presets MaterialManager ships with.
  const [presets, setPresets] = useState<MaterialPreset[]>(() => materialManager.getMaterialPresets());

  // Undo/redo bridge: marker add/delete is a change to this model's scene-edits record, not
  // to a mesh, so the workspace's history replays it through these operations instead of
  // duplicating the persistence (and its failure handling) there. Replays deliberately do
  // not dispatch naviz:swatchHistory.
  useEffect(() => {
    return registerSwatchHistoryOps({
      remove: async (id) => {
        const current = markersRef.current;
        const next = current.filter((m) => m.id !== id);
        if (next.length === current.length) return true;
        setMarkers(next);
        const saved = await savePartialFeatureState(roomId, { swatches: next });
        if (!saved) setMarkers(current);
        return saved;
      },
      restore: async (marker) => {
        const current = markersRef.current;
        if (current.some((m) => m.id === marker.id)) return true;
        const next = [...current, marker];
        setMarkers(next);
        const saved = await savePartialFeatureState(roomId, { swatches: next });
        if (!saved) setMarkers(current);
        return saved;
      },
    });
  }, [roomId]);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    loadSceneEdits(roomId).then((data) => {
      if (!cancelled) setMarkers(data?.features?.swatches ?? []);
    }).finally(() => {
      if (!cancelled) setIsLoading(false);
    });
    return () => { cancelled = true; };
  }, [roomId]);

  // Render/sync the diamond marker meshes whenever the marker list changes.
  useEffect(() => {
    const currentIds = new Set(markers.map((m) => m.id));
    markerMeshesRef.current.forEach((mesh, id) => {
      if (!currentIds.has(id)) {
        // dispose()'s second arg (disposeMaterialAndTextures) defaults to false - each
        // marker has its own DynamicTexture baked just for it, so leaving it out here
        // would leak a texture every time a marker is deleted.
        mesh.dispose(false, true);
        markerMeshesRef.current.delete(id);
      }
    });

    markers.forEach((marker) => {
      if (markerMeshesRef.current.has(marker.id)) return;
      const pin = MeshBuilder.CreatePlane(`swatch_marker_${marker.id}`, { size: 0.55 }, scene);
      attachToModelSpace(scene, pin);
      pin.position = new Vector3(marker.position.x, marker.position.y + 0.05, marker.position.z);
      pin.billboardMode = Mesh.BILLBOARDMODE_ALL;
      pin.renderingGroupId = 1;

      // A diamond with a paint-drop glyph - distinct from HotspotNavigation's arrow
      // diamonds (jump-here) and AnnotationTool's note cards (read-this), so all three
      // marker families read as different actions at a glance.
      const texture = new DynamicTexture(`swatch_marker_tex_${marker.id}`, { width: 128, height: 128 }, scene, true);
      texture.hasAlpha = true;
      const ctx = texture.getContext() as CanvasRenderingContext2D;
      ctx.clearRect(0, 0, 128, 128);
      ctx.save();
      ctx.translate(64, 64);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = 'rgba(31, 31, 32, 0.82)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = 5;
      const half = 38;
      ctx.beginPath();
      ctx.rect(-half, -half, half * 2, half * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.ellipse(64, 58, 14, 18, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillRect(60, 76, 8, 10);
      texture.update();

      const mat = new StandardMaterial(`swatch_marker_mat_${marker.id}`, scene);
      mat.diffuseTexture = texture;
      mat.useAlphaFromDiffuseTexture = true;
      mat.emissiveColor = new Color3(1, 1, 1);
      mat.backFaceCulling = false;
      // Sits only 0.05 units off the surface it was placed on - now that markers
      // correctly respect real depth (an earlier fix), that's thin enough to clip into
      // the surface itself from some angles. Same small camera-ward bias as the popup
      // plane, for the same reason.
      mat.zOffset = -2;
      pin.material = mat;
      markerMeshesRef.current.set(marker.id, pin);
    });
  }, [markers, scene]);

  useEffect(() => {
    return () => {
      markerMeshesRef.current.forEach((mesh) => mesh.dispose(false, true));
      markerMeshesRef.current.clear();
      popupPlaneRef.current?.dispose(false, true);
      popupPlaneRef.current = null;
    };
  }, []);

  // The popup used to be a Rectangle on a shared AdvancedDynamicTexture.CreateFullscreenUI
  // - a flat 2D layer composited onto the regular canvas. A WebXR immersive session
  // renders straight to the headset's own framebuffers and never draws that canvas
  // overlay at all, so the swatch popup was invisible in VR even though the marker
  // itself (a real 3D mesh) showed up fine - the same reason XRManager's AR controls
  // needed a raw DOM overlay instead of Babylon GUI. CreateForMesh is the fix: it puts
  // the GUI onto an actual plane that's part of the 3D scene, so it renders (and is
  // clickable via the VR controller's own pointer-selection, same as the marker) exactly
  // like any other object - in the headset, not just on a flat desktop overlay. Created
  // fresh per popup (not once up front) since each one needs its own plane positioned at
  // its own marker.
  const popupPlaneRef = useRef<Mesh | null>(null);

  const closeSwatchPopup = useCallback(() => {
    if (popupPlaneRef.current) {
      // dispose()'s disposeMaterialAndTextures arg defaults to false - a popup gets a
      // fresh CreateForMesh material/texture every time it opens, so leaving this out
      // would leak one on every close (and every reopen, since each open also closes
      // whatever was already showing).
      popupPlaneRef.current.dispose(false, true);
      popupPlaneRef.current = null;
    }
    setOpenPopupMarkerId(null);
  }, []);

  // Real-world-accurate texture tiling, the same "set the texture's true physical size
  // once" workflow as SketchUp's Fixed Pins - a tile/plank image repeats at its authored
  // real-world size across the mesh's actual footprint instead of stretching once across
  // however big the mesh happens to be. This used to just multiply the mesh's EXISTING
  // UV coordinates via texture.uScale/vScale, which only tiles correctly if those UVs
  // already span a clean 0..1 across the surface - many real architectural exports
  // (a fence with a frame + repeated slats, multi-part furniture baked into one texture
  // atlas) have nothing like that, so the tiling came out wrong or the applied look
  // seemed broken/absent. This instead throws away whatever UVs the mesh came with and
  // generates fresh ones directly from real vertex world positions (a planar projection
  // onto the mesh's two dominant axes), so the tiling is correct regardless of the
  // source file's own UV layout.
  const applyTextureOption = useCallback((mesh: AbstractMesh, option: SwatchOption, bakedImage: BaseTexture | null) => {
    if (!option.textureDataUrl) return;
    const material = new PBRMaterial(`swatch_tex_${option.id}_${Date.now()}`, scene);
    const texture = new Texture(option.textureDataUrl, scene);
    texture.wrapU = Texture.WRAP_ADDRESSMODE;
    texture.wrapV = Texture.WRAP_ADDRESSMODE;
    // On a baked mesh the baked image stays on as a lightmap (adaptSwatchMaterial), read
    // through its own UV set - so the tiling UVs go into the OTHER channel instead of
    // overwriting the one the bake needs.
    const bakedChannel = bakedImage ? bakedImage.coordinatesIndex : -1;
    const tilingChannel = bakedChannel === 0 ? 1 : 0;
    const tilingKind = tilingChannel === 1 ? VertexBuffer.UV2Kind : VertexBuffer.UVKind;
    texture.coordinatesIndex = tilingChannel;

    const bb = mesh.getBoundingInfo().boundingBox;
    const axes: Array<'x' | 'y' | 'z'> = ['x', 'y', 'z'];
    const extentsByAxis = axes
      .map((axis) => ({ axis, size: bb.maximumWorld[axis] - bb.minimumWorld[axis] }))
      .sort((a, b) => b.size - a.size);
    const uAxis = extentsByAxis[0].axis;
    const vAxis = extentsByAxis[1].axis;
    const tileWidthM = (option.tileWidthCm ?? 30) / 100;
    const tileHeightM = (option.tileHeightCm ?? 30) / 100;

    // A thin instance/InstancedMesh has no vertex data of its own (it shares its source
    // mesh's), so getVerticesData returns null - fall back to scaling whatever UVs it
    // already has rather than silently doing nothing.
    const positions = mesh.getVerticesData(VertexBuffer.PositionKind);
    const worldMatrix = mesh.computeWorldMatrix(true);
    if (positions) {
      const vertexCount = positions.length / 3;
      const newUVs = new Float32Array(vertexCount * 2);
      const worldPos = new Vector3();
      for (let i = 0; i < vertexCount; i++) {
        Vector3.TransformCoordinatesFromFloatsToRef(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2], worldMatrix, worldPos);
        newUVs[i * 2] = (worldPos[uAxis] - bb.minimumWorld[uAxis]) / tileWidthM;
        newUVs[i * 2 + 1] = (worldPos[vAxis] - bb.minimumWorld[vAxis]) / tileHeightM;
      }
      mesh.setVerticesData(tilingKind, newUVs, true);
    } else {
      // No vertex data of its own to add a UV set to - tile over its existing UVs.
      texture.coordinatesIndex = 0;
      const surfaceWidthM = extentsByAxis[0].size;
      const surfaceHeightM = extentsByAxis[1].size;
      texture.uScale = Math.max(surfaceWidthM / tileWidthM, 0.01);
      texture.vScale = Math.max(surfaceHeightM / tileHeightM, 0.01);
    }

    material.albedoTexture = texture;
    material.roughness = 0.85;
    material.metallic = 0;
    mesh.material = material;
  }, [scene]);

  // Pins one of the model's OWN existing materials (e.g. "groundMaterial") onto the
  // target mesh. Always clones it fresh rather than assigning the same live material
  // object - if it just assigned the original reference, switching one marked mesh to
  // "groundMaterial" would make it visually identical to every OTHER mesh already using
  // that material, AND a later edit to the original in the Material Editor (which does
  // mutate in place) would silently change this mesh's look too. Cloning makes this
  // marker's result a fully independent copy: applying it only ever changes the one
  // mesh the marker was placed on, never any other mesh sharing the source material.
  const applySceneMaterialOption = useCallback((mesh: AbstractMesh, option: SwatchOption) => {
    const source = getSceneMaterials(scene).find((m) => m.name === option.sourceMaterialName);
    if (!source) {
      showToast.error(`"${option.sourceMaterialName}" is no longer in this scene`);
      return;
    }
    const clone = source.clone(`swatch_${option.id}_${Date.now()}`);
    if (clone) mesh.material = clone;
  }, [scene]);

  const applyOption = useCallback((mesh: AbstractMesh, option: SwatchOption) => {
    // A thin architectural wall/panel is very often modeled single-sided but with
    // backFaceCulling explicitly turned off so it's still visible from both directions.
    // applySceneMaterialOption's clone() already carries that over, but a brand new
    // material (the texture and preset paths) starts from Babylon's own default
    // (culling ON) - losing it made a previously-both-sides-visible mesh "go black"
    // (really: culled/invisible, showing whatever's behind) the moment you rotated
    // around to its far side. Defaults to double-sided (false) if there was no
    // previous material at all - a stray extra backface rendered is a far smaller
    // problem than an invisible wall.
    const previousBackFaceCulling = mesh.material?.backFaceCulling ?? false;
    // Reported: applying a swatch then pressing Ctrl+Z said "Nothing to undo" - this
    // panel never told BabylonWorkspace.tsx's undo history about the change at all. All
    // three branches below fully REPLACE mesh.material with a new object (never mutate
    // the existing one in place), so this is exactly the same "materialSwap" undo kind
    // MaterialEditor.tsx's own material-type switcher already dispatches for the same
    // reason (see its naviz:materialSwapUndo event) - reusing it here, rather than
    // inventing a second mechanism, is what makes Ctrl+Z actually swap the old material
    // object back. Skipped if there's no previous material at all (nothing to restore).
    if (mesh.material) {
      window.dispatchEvent(new CustomEvent('naviz:materialSwapUndo', { detail: { mesh, previousMaterial: mesh.material } }));
    }
    // Read before the swap: a mesh that's already been swatched keeps its original bake
    // as the new material's lightmap, so take it from there on a second swap.
    const previous = mesh.material;
    const bakedImage = bakedImageOf(previous)
      ?? (previous instanceof PBRMaterial && previous.unlit ? previous.lightmapTexture : null);
    if (option.kind === 'texture') {
      applyTextureOption(mesh, option, bakedImage);
    } else if (option.kind === 'scene-material') {
      applySceneMaterialOption(mesh, option);
    } else if (option.presetId) {
      const material = materialManager.createMaterialFromPreset(option.presetId);
      if (material) materialManager.applyMaterialToMesh(material.name, mesh);
    }
    // A scene-material clone already carries its own (lit or baked) setup.
    if (option.kind !== 'scene-material') adaptSwatchMaterial(scene, mesh, bakedImage);
    if (mesh.material) mesh.material.backFaceCulling = previousBackFaceCulling;
    showToast.success(`Applied ${option.label}`);
    closeSwatchPopup();
  }, [scene, applyTextureOption, applySceneMaterialOption, materialManager, closeSwatchPopup]);

  // Click a marker (outside placing mode) to open its round swatch popup right above it.
  useEffect(() => {
    if (isPlacing) return;
    const observer = scene.onPointerObservable.add((pointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERPICK) return;
      const mesh = pointerInfo.pickInfo?.pickedMesh;
      // A click on the popup panel itself (e.g. one of its swatch buttons) also produces
      // a real pick against that plane - without this check, clicking a swatch would
      // immediately close the very popup it's part of, right before applyOption's own
      // closeSwatchPopup() call ran.
      if (mesh?.name.startsWith('swatch_popup_panel_')) return;
      if (!mesh?.name.startsWith('swatch_marker_')) {
        closeSwatchPopup();
        return;
      }
      const id = mesh.name.slice('swatch_marker_'.length);
      // Click the SAME marker that's already open again to close it (a plain toggle),
      // rather than always tearing down and immediately reopening the identical popup.
      if (openPopupMarkerId === id) {
        closeSwatchPopup();
        return;
      }
      const marker = markers.find((m) => m.id === id);
      if (!marker || marker.options.length === 0) return;
      const targetMesh = resolveMeshRef(scene, marker.meshId, marker.meshName, marker.position);
      if (!targetMesh) {
        showToast.error('The mesh this swatch was placed on is no longer in the scene');
        return;
      }

      closeSwatchPopup();

      // A world-space plane, not a screen-space overlay - see the comment on
      // popupPlaneRef above for why (VR visibility). Billboarded so it always faces
      // whoever's looking at it, whether that's the desktop orbit camera or the actual
      // position of someone's head in a VR headset. Texture pixel size keeps the same
      // proportions the old screen-space card used (options*52+16 by 68), just at 2x
      // resolution for a crisper look on a world-space surface; the plane's real-world
      // size is derived from that same aspect ratio rather than a hardcoded guess.
      const texWidth = marker.options.length * 104 + 32;
      const texHeight = 136;
      const planeHeight = 0.22;
      const planeWidth = planeHeight * (texWidth / texHeight);
      const plane = MeshBuilder.CreatePlane(`swatch_popup_panel_${id}`, { width: planeWidth, height: planeHeight }, scene);
      attachToModelSpace(scene, plane);
      // zOffset alone (below) wasn't enough to stop this clipping into nearby geometry -
      // it's only a small render-time depth bias for fixing z-fighting/precision, not a
      // real position change, so it can't help when the popup is genuinely positioned
      // behind/inside actual geometry (a tall panel extending well above the marker).
      // Actually moving it a real distance toward wherever the camera currently is -
      // not just "up" - guarantees it ends up between the camera and the wall no matter
      // how tall the marked surface is or which angle it's viewed from.
      // The marker may sit under XRManager's VR/AR model root, where .position is local,
      // not world - using it directly put the popup at the model's old, un-moved spot in VR.
      const camera = scene.activeCamera;
      const anchor = mesh.getAbsolutePosition().clone();
      const towardCamera = camera ? camera.globalPosition.subtract(anchor).normalize() : new Vector3(0, 0, 1);
      plane.setAbsolutePosition(anchor.add(new Vector3(0, 0.3, 0)).add(towardCamera.scale(0.35)));
      plane.billboardMode = Mesh.BILLBOARDMODE_ALL;
      plane.renderingGroupId = 1;

      const texture = AdvancedDynamicTexture.CreateForMesh(plane, texWidth, texHeight, true);
      // Since markers now correctly respect real depth (an earlier fix - they used to
      // render straight through walls), this popup can end up clipping INTO whatever
      // surface/structure it happens to be positioned close to (a header beam, an
      // adjacent panel) instead of clearing it, since 0.42 units of vertical offset
      // isn't always enough room. A small negative zOffset biases it a touch closer to
      // the camera in the depth comparison without moving it - enough to clear the
      // surface it's mounted near, not enough to ignore real occlusion from something
      // genuinely separate further away.
      if (plane.material) plane.material.zOffset = -2;

      const card = new Rectangle(`swatch_popup_${id}`);
      card.width = '100%';
      card.height = '100%';
      card.cornerRadius = 34;
      // Cyan rim + a translucent navy fill, matching the workspace's glass panels - this used
      // to be a red-rimmed, opaque brown-black card that read as a system error dialog.
      card.color = '#38bdf8';
      card.thickness = 3;
      card.background = '#0d1420';
      card.alpha = 0.82;
      texture.addControl(card);

      const row = new StackPanel(`swatch_popup_row_${id}`);
      row.isVertical = false;
      row.spacing = 16;
      card.addControl(row);

      marker.options.forEach((option) => {
        const swatch = new Rectangle(`swatch_btn_${option.id}`);
        swatch.widthInPixels = 88;
        swatch.heightInPixels = 88;
        swatch.cornerRadius = 44;
        swatch.thickness = 4;
        swatch.color = '#fff';
        swatch.clipChildren = true;
        swatch.background = option.previewColor || '#4a4a4b';
        if (option.kind === 'texture' && option.textureDataUrl) {
          const img = new GuiImage(`swatch_img_${option.id}`, option.textureDataUrl);
          img.stretch = GuiImage.STRETCH_UNIFORM;
          swatch.addControl(img);
        }
        swatch.onPointerClickObservable.add(() => applyOption(targetMesh, option));
        row.addControl(swatch);
      });

      popupPlaneRef.current = plane;
      setOpenPopupMarkerId(id);
    });
    return () => { scene.onPointerObservable.remove(observer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlacing, scene, markers, applyOption, closeSwatchPopup, openPopupMarkerId]);

  // Click-to-place: the next click on the model (not an existing marker) picks the target
  // mesh and captures where the marker itself should sit.
  useEffect(() => {
    if (!isPlacing) return;
    const observer = scene.onPointerObservable.add((pointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERPICK) return;
      const pickResult = scene.pick(scene.pointerX, scene.pointerY, (m) => !m.name.startsWith('swatch_marker_') && !m.name.startsWith('swatch_popup_panel_'));
      if (!pickResult?.hit || !pickResult.pickedPoint || !pickResult.pickedMesh) {
        showToast.info('Click directly on a mesh to place a swatch marker');
        return;
      }
      // Saved in model space so it stays on the same spot when VR/AR moves the model.
      setDraftMarker({ meshId: pickResult.pickedMesh.id, meshName: pickResult.pickedMesh.name, position: toModelSpace(scene, pickResult.pickedPoint) });
      setDraftOptions([]);
      setIsPlacing(false);
    });
    return () => { scene.onPointerObservable.remove(observer); };
  }, [isPlacing, scene]);

  // Picking a preset that's itself a previously-uploaded texture (see addTextureOption
  // below) must stay a texture option, not a flat-color one - createMaterialFromPreset/
  // applyMaterialToMesh only ever read diffuseColor/metallic/roughness, so routing a
  // texture preset through the 'preset' kind would silently apply a plain grey material
  // with the image lost.
  const addPresetOption = (preset: MaterialPreset) => {
    const textureDataUrl = preset.properties?.textureDataUrl as string | undefined;
    setDraftOptions((prev) => [...prev, textureDataUrl ? {
      id: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: preset.name,
      kind: 'texture',
      textureDataUrl,
      tileWidthCm: preset.properties?.tileWidthCm ?? 30,
      tileHeightCm: preset.properties?.tileHeightCm ?? 30,
    } : {
      id: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: preset.name,
      kind: 'preset',
      presetId: preset.id,
      previewColor: hexToRgba(preset.preview, preset.properties?.alpha ?? 1),
    }]);
  };

  const addSceneMaterialOption = (mat: Material) => {
    setDraftOptions((prev) => [...prev, {
      id: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label: mat.name,
      kind: 'scene-material',
      sourceMaterialName: mat.name,
      previewColor: materialPreviewColor(mat),
    }]);
  };

  const addTextureOption = async (file: File) => {
    let dataUrl: string;
    try {
      dataUrl = await downscaleImageFile(file, MAX_TEXTURE_DIMENSION);
    } catch {
      showToast.error('Could not read that image file');
      return;
    }
    const label = file.name.replace(/\.[^.]+$/, '');
    setDraftOptions((prev) => [...prev, {
      id: `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      kind: 'texture',
      textureDataUrl: dataUrl,
      tileWidthCm: 30,
      tileHeightCm: 30,
    }]);
    // Registers it as an additional material slot (MaterialManager.getMaterialPresets/
    // addCustomPreset) so a LATER marker can reuse this same texture straight from the
    // "existing material slots" row above instead of re-uploading the file every time -
    // in-memory for this session only, same as MaterialManager's other custom presets.
    const presetId = `custom_texture_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const added = materialManager.addCustomPreset({
      id: presetId,
      name: label,
      description: `Uploaded texture: ${label}`,
      materialType: 'pbr',
      category: 'custom',
      preview: dataUrl,
      properties: { textureDataUrl: dataUrl, tileWidthCm: 30, tileHeightCm: 30 },
    });
    if (added) setPresets(materialManager.getMaterialPresets());
  };

  const updateTileSize = (optionId: string, field: 'tileWidthCm' | 'tileHeightCm', value: number) => {
    setDraftOptions((prev) => prev.map((o) => (o.id === optionId ? { ...o, [field]: value } : o)));
  };

  const removeDraftOption = (optionId: string) => {
    setDraftOptions((prev) => prev.filter((o) => o.id !== optionId));
  };

  const handleSaveMarker = async () => {
    if (!draftMarker || draftOptions.length === 0) return;
    const marker: SwatchMarker = {
      id: `sw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      meshId: draftMarker.meshId,
      meshName: draftMarker.meshName,
      position: { x: draftMarker.position.x, y: draftMarker.position.y, z: draftMarker.position.z },
      options: draftOptions,
    };
    const next = [...markers, marker];
    setMarkers(next);
    // Actually wait for and check this - a payload the backend rejects (uploaded
    // textures can make this record large) used to fail completely silently, so the
    // marker looked saved in this browser but was never on the server at all: gone on
    // reload, never visible to any other client.
    const saved = await savePartialFeatureState(roomId, { swatches: next });
    if (saved) {
      window.dispatchEvent(new CustomEvent('naviz:swatchHistory', { detail: { action: 'add', marker } }));
      showToast.success('Material swatch marker added');
      setDraftMarker(null);
      setDraftOptions([]);
    } else {
      showToast.error('Could not save this marker', 'It will disappear on reload - try again or use a smaller texture image');
    }
  };

  const handleDeleteMarker = async (id: string) => {
    const previous = markers;
    const removed = markers.find((m) => m.id === id);
    const next = markers.filter((m) => m.id !== id);
    setMarkers(next);
    const saved = await savePartialFeatureState(roomId, { swatches: next });
    if (!saved) {
      setMarkers(previous); // undo the optimistic removal - it never actually left the server
      showToast.error('Could not delete this marker', 'Try again');
    } else if (removed) {
      window.dispatchEvent(new CustomEvent('naviz:swatchHistory', { detail: { action: 'delete', marker: removed } }));
    }
  };

  return (
    <div ref={panelRef} style={panelStyle} className={`nz-toolcard fixed right-4 z-40 w-80 max-w-[90vw] text-white flex-col max-h-[70vh] overflow-hidden ${visible ? 'flex' : 'hidden'}`}>
      <div className="nz-toolcard-head shrink-0">
        <span className="nz-toolcard-title">
          <span className="nz-toolcard-dot" /> Material swatches
          <span className="nz-toolcard-hint">pick a finish</span>
        </span>
        <button onClick={onClose} className="nz-toolcard-x" aria-label="Close material swatches">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-3 border-b border-gray-700 shrink-0">
        {!isPlacing && !draftMarker && (
          <Button size="sm" className="w-full" onClick={() => setIsPlacing(true)}>
            <Plus className="w-3.5 h-3.5 mr-1" /> Add swatch marker
          </Button>
        )}
        {isPlacing && (
          <div className="text-xs text-cyan-300 text-center py-1.5 bg-cyan-500/10 border border-cyan-500/30 rounded">
            Click the mesh you want to offer material choices for (e.g. a floor)...
          </div>
        )}
        {draftMarker && (
          <div className="space-y-2">
            <div className="text-xs text-gray-400">On: <span className="text-gray-200">{draftMarker.meshName}</span></div>
            <div className="text-xs text-gray-400">Add as many material options as you want ({draftOptions.length} so far):</div>

            {draftOptions.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {draftOptions.map((o) => (
                  <div key={o.id} className="relative">
                    <div
                      className="w-9 h-9 rounded-full border-2 border-slate-600 bg-cover bg-center flex items-center justify-center text-[9px] overflow-hidden"
                      style={o.kind === 'texture' ? { backgroundImage: `url(${o.textureDataUrl})` } : { background: o.previewColor }}
                      title={o.label}
                    />
                    {o.kind === 'texture' && (
                      <div className="flex gap-1 mt-1">
                        <input type="number" min={1} value={o.tileWidthCm} onChange={(e) => updateTileSize(o.id, 'tileWidthCm', Number(e.target.value))} className="w-9 bg-slate-800 border border-slate-600 rounded text-[10px] px-0.5" title="Tile width (cm)" />
                        <input type="number" min={1} value={o.tileHeightCm} onChange={(e) => updateTileSize(o.id, 'tileHeightCm', Number(e.target.value))} className="w-9 bg-slate-800 border border-slate-600 rounded text-[10px] px-0.5" title="Tile height (cm)" />
                      </div>
                    )}
                    <button onClick={() => removeDraftOption(o.id)} className="absolute -top-1 -right-1 bg-red-500 rounded-full w-3.5 h-3.5 flex items-center justify-center text-[8px]" aria-label="Remove option">×</button>
                  </div>
                ))}
              </div>
            )}

            {getSceneMaterials(scene).length > 0 && (
              <>
                <div className="text-[10px] text-gray-500 uppercase tracking-wide">From materials already on this model</div>
                <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                  {getSceneMaterials(scene).map((mat) => (
                    <button
                      key={mat.uniqueId}
                      onClick={() => addSceneMaterialOption(mat)}
                      className="w-7 h-7 rounded-full border border-slate-600 hover:border-cyan-400 transition-colors"
                      style={{ background: materialPreviewColor(mat) }}
                      title={mat.name}
                    />
                  ))}
                </div>
              </>
            )}
            <div className="text-[10px] text-gray-500 uppercase tracking-wide">From existing material slots</div>
            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
              {presets.map((preset) => {
                const isTexture = preset.preview.startsWith('data:image');
                const alpha = preset.properties?.alpha ?? 1;
                return (
                  <button
                    key={preset.id}
                    onClick={() => addPresetOption(preset)}
                    className="w-7 h-7 rounded-full border border-slate-600 hover:border-cyan-400 transition-colors bg-cover bg-center"
                    style={isTexture ? { backgroundImage: `url(${preset.preview})` } : { background: hexToRgba(preset.preview, alpha) }}
                    title={alpha < 1 ? `${preset.name} (${Math.round(alpha * 100)}% opacity)` : preset.name}
                  />
                );
              })}
            </div>
            <label className="flex items-center justify-center gap-1.5 text-xs text-gray-300 border border-dashed border-slate-600 rounded py-1.5 cursor-pointer hover:border-cyan-500 transition-colors">
              <Upload className="w-3 h-3" /> Upload a texture (real-world tile size)
              <input type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) addTextureOption(f); e.target.value = ''; }} />
            </label>

            <div className="flex gap-2 pt-1">
              <Button size="sm" className="flex-1" disabled={draftOptions.length === 0} onClick={handleSaveMarker}>Save marker</Button>
              <Button size="sm" variant="outline" onClick={() => { setDraftMarker(null); setDraftOptions([]); }}>Cancel</Button>
            </div>
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
        {isLoading && (
          <div className="flex items-center justify-center py-6 text-gray-400 gap-2">
            <div className="animate-spin w-4 h-4 border-2 border-cyan-500 border-t-transparent rounded-full" />
            Loading swatch markers...
          </div>
        )}
        {!isLoading && markers.length === 0 && (
          <div className="text-center text-gray-500 text-sm py-6">
            No swatch markers yet. Click "Add swatch marker" and pick a mesh.
          </div>
        )}
        {markers.map((m) => (
          <div key={m.id} className="p-2.5 bg-slate-800/50 border border-slate-700/80 rounded-lg">
            <div className="flex items-start justify-between gap-2">
              <button onClick={() => setExpandedMarkerId((prev) => (prev === m.id ? null : m.id))} className="text-left flex-1 text-sm text-gray-100 hover:text-cyan-300 transition-colors">
                {m.meshName} <span className="text-gray-500 text-xs">({m.options.length} option{m.options.length === 1 ? '' : 's'})</span>
              </button>
              <button onClick={() => handleDeleteMarker(m.id)} className="text-gray-500 hover:text-red-400 transition-colors shrink-0" aria-label="Delete marker">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
            {expandedMarkerId === m.id && (
              <div className="flex gap-1.5 mt-2">
                {m.options.map((o) => (
                  <div key={o.id} className="w-7 h-7 rounded-full border border-slate-600 bg-cover bg-center" style={o.kind === 'texture' ? { backgroundImage: `url(${o.textureDataUrl})` } : { background: o.previewColor }} title={o.label} />
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export default MeshMaterialSwatches;
