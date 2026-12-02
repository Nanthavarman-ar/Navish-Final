import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Scene, Mesh, MeshBuilder, StandardMaterial, DynamicTexture, Color3, Vector3, PointerEventTypes, ArcRotateCamera, Animation } from '@babylonjs/core';
import { AdvancedDynamicTexture, Rectangle, TextBlock } from '@babylonjs/gui';
import { X, Trash2, Plus } from 'lucide-react';
import { Button } from './ui/button';
import { supabase, projectId } from '../supabase/client';
import { showToast } from './utils/toast';
import { usePanelStack } from '../hooks/usePanelStack';
import { attachToModelSpace, fromModelSpace, toModelSpace } from './utils/xrModelSpace';
import { registerAnnotationHistoryOps, type AnnotationRecord } from './utils/historyBridge';

interface AnnotationToolProps {
  scene: Scene;
  roomId: string;
  onClose: () => void;
  // Whether the panel itself is showing - the pin markers below stay in the 3D scene and
  // keep loading/syncing regardless (see the root element's visibility toggle at the bottom
  // of this file), so closing the panel no longer makes every note marker vanish from the
  // model. Defaults true so callers that don't pass this (tests, older call sites) keep the
  // previous always-visible-while-mounted behavior.
  visible?: boolean;
}

interface Annotation {
  id: string;
  text: string;
  position: { x: number; y: number; z: number };
  authorName?: string;
  createdAt: string;
}

const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

const AnnotationTool: React.FC<AnnotationToolProps> = ({ scene, roomId, onClose, visible = true }) => {
  const { ref: panelRef, style: panelStyle } = usePanelStack('top-left');
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isPlacing, setIsPlacing] = useState(false);
  const [pendingPosition, setPendingPosition] = useState<Vector3 | null>(null);
  const [draftText, setDraftText] = useState('');
  const pinMeshesRef = useRef<Map<string, Mesh>>(new Map());
  // Which note's text popup is currently shown in the 3D scene (click its pin to open,
  // click again/click elsewhere to close) - separate from the side panel list.
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);
  // A world-space plane, not AdvancedDynamicTexture.CreateFullscreenUI (a flat 2D layer
  // composited onto the regular canvas) - a WebXR immersive session never draws that
  // canvas at all, so the note popup was invisible in VR even though the pin itself (a
  // real 3D mesh) showed up fine. Same fix as MeshMaterialSwatches' own swatch popup.
  const popupPlaneRef = useRef<Mesh | null>(null);

  const getAuthHeaders = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token;
    if (!token) throw new Error('Not signed in');
    return { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' };
  }, []);

  // Undo/redo bridge: the workspace's history stack calls these instead of talking to the
  // annotations API itself, so this panel's list, the 3D pins and the server all stay in
  // step. Deliberately does not dispatch naviz:annotationHistory - that event is for changes
  // the USER made; replaying one must not push a new history entry.
  useEffect(() => {
    return registerAnnotationHistoryOps({
      remove: async (id) => {
        try {
          const headers = await getAuthHeaders();
          const response = await fetch(`${functionsBaseUrl}/api/annotations/${encodeURIComponent(roomId)}/${id}`, {
            method: 'DELETE',
            headers,
          });
          if (!response.ok) return false;
          setAnnotations((prev) => prev.filter((a) => a.id !== id));
          return true;
        } catch (error) {
          console.error('Undo could not delete the note:', error);
          return false;
        }
      },
      restore: async (record: AnnotationRecord) => {
        try {
          const headers = await getAuthHeaders();
          const response = await fetch(`${functionsBaseUrl}/api/annotations/${encodeURIComponent(roomId)}`, {
            method: 'POST',
            headers,
            // `restoreOf` asks the server to put the deleted note's own archived copy back
            // (original id, author and createdAt) instead of posting a new note attributed to
            // whoever pressed Ctrl+Z - the client is not trusted to name an author.
            body: JSON.stringify({ text: record.text, position: record.position, restoreOf: record.id }),
          });
          if (!response.ok) return null;
          const data = await response.json();
          const annotation = data?.annotation as AnnotationRecord | undefined;
          if (!annotation) return null;
          setAnnotations((prev) => (prev.some((a) => a.id === annotation.id) ? prev : [...prev, annotation]));
          return annotation;
        } catch (error) {
          console.error('Undo could not restore the note:', error);
          return null;
        }
      },
    });
  }, [roomId, getAuthHeaders]);

  // Load existing annotations for this workspace
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setIsLoading(true);
      try {
        // Signed-out visitors (the public workspace preview) simply have no notes -
        // this used to throw and pop a "Could not load annotations" error toast at them.
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          if (!cancelled) setAnnotations([]);
          return;
        }
        const headers = await getAuthHeaders();
        const response = await fetch(`${functionsBaseUrl}/api/annotations/${encodeURIComponent(roomId)}`, { headers });
        if (!response.ok) throw new Error(`Failed to load annotations (${response.status})`);
        const data = await response.json();
        if (!cancelled) setAnnotations(data.annotations || []);
      } catch (error) {
        console.error('Failed to load annotations:', error);
        if (!cancelled) showToast.error('Could not load annotations');
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };
    load();
    return () => { cancelled = true; };
  }, [roomId, getAuthHeaders]);

  // Render/sync pin meshes in the 3D scene whenever the annotation list changes
  useEffect(() => {
    const currentIds = new Set(annotations.map(a => a.id));

    // Remove pins for annotations that no longer exist
    pinMeshesRef.current.forEach((mesh, id) => {
      if (!currentIds.has(id)) {
        // dispose()'s disposeMaterialAndTextures arg defaults to false - each pin has
        // its own DynamicTexture baked just for it, so leaving it out would leak a
        // texture every time a note is deleted.
        mesh.dispose(false, true);
        pinMeshesRef.current.delete(id);
      }
    });

    // Add pins for new annotations - a billboarded "note" card (not an abstract cone/pin)
    // so it actually reads as a note at a glance, always facing the camera regardless of
    // view angle. renderingGroupId 1 (after the default opaque group 0) makes it draw on
    // top of nearby glass/transparent surfaces instead of getting lost behind them. Pickable
    // (clicking one opens its text popup, see the click-to-toggle effect below) - the
    // placement click handler explicitly excludes annotation_pin_* meshes from its own pick
    // so placing a new note right next to an existing one still hits the model, not the pin.
    annotations.forEach((annotation) => {
      if (pinMeshesRef.current.has(annotation.id)) return;
      // 0.4 world units (was) is a genuinely small click target at typical architectural
      // scale and camera distance - easy to miss, which read as "clicking the note does
      // nothing" even though the handler itself was working correctly.
      const pin = MeshBuilder.CreatePlane(`annotation_pin_${annotation.id}`, { size: 0.55 }, scene);
      attachToModelSpace(scene, pin);
      pin.position = new Vector3(annotation.position.x, annotation.position.y + 0.28, annotation.position.z);
      pin.billboardMode = Mesh.BILLBOARDMODE_ALL;
      pin.renderingGroupId = 1;

      const texture = new DynamicTexture(`annotation_tex_${annotation.id}`, { width: 128, height: 128 }, scene, true);
      texture.hasAlpha = true;
      const ctx = texture.getContext() as CanvasRenderingContext2D;
      ctx.clearRect(0, 0, 128, 128);
      // Note card with a folded corner
      ctx.fillStyle = '#fbbf24';
      ctx.fillRect(12, 8, 104, 112);
      ctx.fillStyle = '#b45309';
      ctx.beginPath();
      ctx.moveTo(92, 8);
      ctx.lineTo(116, 32);
      ctx.lineTo(92, 32);
      ctx.closePath();
      ctx.fill();
      // Text lines
      ctx.strokeStyle = 'rgba(120, 53, 15, 0.85)';
      ctx.lineWidth = 6;
      ctx.lineCap = 'round';
      [[28, 50, 100, 50], [28, 68, 100, 68], [28, 86, 72, 86]].forEach(([x1, y1, x2, y2]) => {
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      });
      texture.update();

      const mat = new StandardMaterial(`annotation_mat_${annotation.id}`, scene);
      mat.diffuseTexture = texture;
      mat.useAlphaFromDiffuseTexture = true;
      mat.emissiveColor = new Color3(1, 1, 1); // unlit - stays clearly visible/readable regardless of scene lighting
      mat.backFaceCulling = false;
      pin.material = mat;
      pinMeshesRef.current.set(annotation.id, pin);
    });

    return () => {
      // Full cleanup only on unmount (handled by the dedicated unmount effect below)
    };
  }, [annotations, scene]);

  // Dispose all pins (and any open popup) on unmount
  useEffect(() => {
    return () => {
      pinMeshesRef.current.forEach((mesh) => mesh.dispose(false, true));
      pinMeshesRef.current.clear();
      popupPlaneRef.current?.dispose(false, true);
      popupPlaneRef.current = null;
    };
  }, []);

  // Click-to-place: when placing mode is active, the next click on a mesh drops a pin there.
  // Excludes annotation_pin_* meshes from the pick so placing a note right next to an
  // existing one still lands on the model surface behind it, not the pin.
  useEffect(() => {
    if (!isPlacing) return;

    const observer = scene.onPointerObservable.add((pointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERPICK) return;
      const pickResult = scene.pick(scene.pointerX, scene.pointerY, (m) => !m.name.startsWith('annotation_pin_') && !m.name.startsWith('annotation_popup_panel_'));
      if (pickResult?.hit && pickResult.pickedPoint) {
        // Saved in model space - in VR/AR the model may be moved/scaled away from its
        // authored position, and the note has to come back to the same spot on it.
        setPendingPosition(toModelSpace(scene, pickResult.pickedPoint));
        setIsPlacing(false);
      } else {
        showToast.info('Click directly on the model to place a note');
      }
    });

    return () => { scene.onPointerObservable.remove(observer); };
  }, [isPlacing, scene]);

  // Click a pin to open a small readable popup with its text right there in the scene;
  // click it again (or click elsewhere) to close it. Skipped while placing a new note so the
  // same click doesn't both toggle a nearby pin's popup and register as a placement miss.
  useEffect(() => {
    if (isPlacing) return;
    const observer = scene.onPointerObservable.add((pointerInfo) => {
      if (pointerInfo.type !== PointerEventTypes.POINTERPICK) return;
      const mesh = pointerInfo.pickInfo?.pickedMesh;
      // A click on the popup panel itself also produces a real pick against that plane -
      // it already closes itself via its own onPointerClickObservable (see the "tap to
      // dismiss" comment below), so this outer handler doesn't need to also react to it.
      if (mesh?.name.startsWith('annotation_popup_panel_')) return;
      if (mesh?.name.startsWith('annotation_pin_')) {
        const id = mesh.name.slice('annotation_pin_'.length);
        setOpenNoteId((prev) => (prev === id ? null : id));
      } else {
        setOpenNoteId(null);
      }
    });
    return () => { scene.onPointerObservable.remove(observer); };
  }, [isPlacing, scene]);

  // Shows/hides the actual popup for whichever note is currently open, as a world-space
  // plane positioned near its pin - not linked-with-mesh screen-space GUI (which is what
  // this was before), since that's exactly the technique that doesn't render in VR.
  // Repositioned real toward-camera distance (not just a render-time depth bias) so it
  // clears whatever surface the pin happens to be mounted near instead of clipping into
  // it, same fix as MeshMaterialSwatches' popup.
  useEffect(() => {
    if (popupPlaneRef.current) {
      // dispose()'s disposeMaterialAndTextures arg defaults to false - a popup gets a
      // fresh CreateForMesh material/texture every time it opens, so leaving this out
      // would leak one on every close (and every reopen).
      popupPlaneRef.current.dispose(false, true);
      popupPlaneRef.current = null;
    }
    if (!openNoteId) return;
    const pin = pinMeshesRef.current.get(openNoteId);
    const annotation = annotations.find((a) => a.id === openNoteId);
    if (!pin || !annotation) return;

    const planeWidth = 0.5;
    const planeHeight = 0.35;
    const texWidth = 380;
    const texHeight = 266;
    const plane = MeshBuilder.CreatePlane(`annotation_popup_panel_${openNoteId}`, { width: planeWidth, height: planeHeight }, scene);
    attachToModelSpace(scene, plane);
    // The pin may sit under XRManager's VR/AR model root, where .position is local, not
    // world - using it directly put the popup at the model's old, un-moved location in VR.
    const camera = scene.activeCamera;
    const anchor = pin.getAbsolutePosition().clone();
    const towardCamera = camera ? camera.globalPosition.subtract(anchor).normalize() : new Vector3(0, 0, 1);
    plane.setAbsolutePosition(anchor.add(new Vector3(0, 0.3, 0)).add(towardCamera.scale(0.35)));
    plane.billboardMode = Mesh.BILLBOARDMODE_ALL;
    plane.renderingGroupId = 1;

    const texture = AdvancedDynamicTexture.CreateForMesh(plane, texWidth, texHeight, true);

    // Dark card + light text, not the pin's bright amber - a near-white/pale-yellow GUI
    // background blooms very strongly under this scene's post-processing (reads as an
    // overexposed glowing pill instead of a readable note), and a dark card is consistent
    // with the rest of this app's panel chrome (gray-900/slate-800) anyway.
    const card = new Rectangle(`annotation_popup_${openNoteId}`);
    card.width = '100%';
    card.height = '100%';
    card.cornerRadius = 22;
    // Amber rim kept (it identifies a note) but on the same translucent navy as the rest of
    // the glass panels, so the popup reads as part of the workspace instead of a slab.
    card.color = '#fbbf24';
    card.thickness = 3;
    card.background = '#0d1420';
    card.alpha = 0.84;
    card.paddingTopInPixels = 16;
    card.paddingBottomInPixels = 16;
    card.paddingLeftInPixels = 18;
    card.paddingRightInPixels = 18;
    // Clicking the card itself (not just its pin) also closes it - a natural "tap to
    // dismiss" affordance once you're already looking right at the note.
    card.onPointerClickObservable.add(() => setOpenNoteId(null));

    const text = new TextBlock(`annotation_popup_text_${openNoteId}`, annotation.text);
    text.color = '#fef3c7';
    text.fontSize = 28;
    text.textWrapping = true;
    text.resizeToFit = true;
    card.addControl(text);

    texture.addControl(card);
    popupPlaneRef.current = plane;
  }, [openNoteId, annotations, scene]);

  const handleSaveAnnotation = async () => {
    if (!pendingPosition || !draftText.trim()) return;
    try {
      const headers = await getAuthHeaders();
      const response = await fetch(`${functionsBaseUrl}/api/annotations/${encodeURIComponent(roomId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: draftText.trim(),
          position: { x: pendingPosition.x, y: pendingPosition.y, z: pendingPosition.z },
        }),
      });
      if (!response.ok) throw new Error(`Failed to save annotation (${response.status})`);
      const data = await response.json();
      setAnnotations((prev) => [...prev, data.annotation]);
      if (data?.annotation) {
        window.dispatchEvent(new CustomEvent('naviz:annotationHistory', {
          detail: { action: 'add', record: data.annotation },
        }));
      }
      showToast.success('Note added');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('Failed to save annotation:', message);
      showToast.error('Failed to save note', message);
    } finally {
      setPendingPosition(null);
      setDraftText('');
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const headers = await getAuthHeaders();
      const response = await fetch(`${functionsBaseUrl}/api/annotations/${encodeURIComponent(roomId)}/${id}`, {
        method: 'DELETE',
        headers,
      });
      if (!response.ok) {
        // Surface the server's actual reason (e.g. "Access denied" - the backend only lets
        // the original author or an admin delete a note) instead of a generic failure with
        // no explanation of why it didn't work.
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || `Failed to delete (${response.status})`);
      }
      const removed = annotations.find((a) => a.id === id);
      setAnnotations((prev) => prev.filter((a) => a.id !== id));
      if (removed) {
        window.dispatchEvent(new CustomEvent('naviz:annotationHistory', {
          detail: { action: 'delete', record: removed },
        }));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('Failed to delete annotation:', message);
      showToast.error('Failed to delete note', message);
    }
  };

  // Moves the camera to the note's exact saved position, not just repointing target from
  // wherever the camera already happened to be - previously target-only meant a far-zoomed-
  // out camera barely appeared to move at all, reading as "clicking a note does nothing".
  const focusAnnotation = (annotation: Annotation) => {
    const camera = scene.activeCamera;
    if (camera instanceof ArcRotateCamera) {
      const target = fromModelSpace(scene, annotation.position);
      const targetRadius = Math.min(camera.radius, 6);
      Animation.CreateAndStartAnimation('annotationFocusTarget', camera, 'target', 30, 20, camera.target.clone(), target, Animation.ANIMATIONLOOPMODE_CONSTANT);
      Animation.CreateAndStartAnimation('annotationFocusRadius', camera, 'radius', 30, 20, camera.radius, targetRadius, Animation.ANIMATIONLOOPMODE_CONSTANT);
    }
    // Also opens the note's popup, same as clicking its pin directly - jumping to a note
    // from the list should let you actually read it, not just point the camera near it.
    setOpenNoteId(annotation.id);
  };

  return (
    <div ref={panelRef} style={panelStyle} className={`nz-toolcard fixed left-4 z-40 w-80 max-w-[90vw] text-white flex-col max-h-[70vh] overflow-hidden ${visible ? 'flex' : 'hidden'}`}>
      <div className="nz-toolcard-head shrink-0">
        <span className="nz-toolcard-title">
          <span className="nz-toolcard-dot" /> Annotations
          <span className="nz-toolcard-hint">tap a pin</span>
        </span>
        <button onClick={onClose} className="nz-toolcard-x" aria-label="Close annotations">
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-3 border-b border-gray-700 shrink-0">
        {!isPlacing && !pendingPosition && (
          <Button size="sm" className="w-full" onClick={() => setIsPlacing(true)}>
            <Plus className="w-3.5 h-3.5 mr-1" /> Add note
          </Button>
        )}
        {isPlacing && (
          <div className="text-xs text-amber-300 text-center py-1.5 bg-amber-500/10 border border-amber-500/30 rounded">
            Click anywhere on the model to place your note...
          </div>
        )}
        {pendingPosition && (
          <div className="space-y-2">
            <textarea
              autoFocus
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              placeholder="What do you want to note here?"
              rows={2}
              className="w-full bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-sm text-white placeholder-gray-500 focus:outline-hidden focus:border-cyan-500 resize-none"
            />
            <div className="flex gap-2">
              <Button size="sm" className="flex-1" disabled={!draftText.trim()} onClick={handleSaveAnnotation}>Save</Button>
              <Button size="sm" variant="outline" onClick={() => { setPendingPosition(null); setDraftText(''); }}>Cancel</Button>
            </div>
          </div>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2">
        {isLoading && (
          <div className="flex items-center justify-center py-6 text-gray-400 gap-2">
            <div className="animate-spin w-4 h-4 border-2 border-cyan-500 border-t-transparent rounded-full" />
            Loading notes...
          </div>
        )}
        {!isLoading && annotations.length === 0 && (
          <div className="text-center text-gray-500 text-sm py-6">
            No notes yet. Click "Add note" and pick a spot on the model.
          </div>
        )}
        {!isLoading && annotations.map((a) => (
          <div key={a.id} className="p-2.5 bg-slate-800/50 border border-slate-700/80 rounded-lg group">
            <div className="flex items-start justify-between gap-2">
              <button onClick={() => focusAnnotation(a)} className="text-left flex-1 text-sm text-gray-100 hover:text-cyan-300 transition-colors">
                {a.text}
              </button>
              <button
                onClick={() => handleDelete(a.id)}
                className="text-gray-500 hover:text-red-400 transition-colors opacity-0 group-hover:opacity-100 shrink-0"
                aria-label="Delete note"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
            {a.authorName && (
              <div className="text-[10px] text-gray-500 mt-1 font-technical">{a.authorName}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

export default AnnotationTool;
