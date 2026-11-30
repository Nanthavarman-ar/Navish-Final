import { Color3, Mesh, MeshBuilder, Scene, StandardMaterial, Texture } from '@babylonjs/core';

/**
 * A layout drawing (plot layout, site plan, survey sheet) laid flat on the ground at
 * true scale, so a building model can be positioned on its actual plot.
 *
 * The scene's unit is one metre (the same convention MeasureTool uses: 1 Babylon unit =
 * 1 m). The drawing is calibrated by one number - the real width the image spans - and
 * every other measurement follows from the image's pixel aspect ratio, so the drawing
 * and the model always agree on scale.
 */

export const SITE_PLAN_MESH_NAME = 'ground_site_plan';
const SITE_PLAN_MATERIAL_NAME = 'site_plan_mat';

export interface SitePlanTransform {
  /** Real-world width the full image spans, in metres. */
  realWidthM: number;
  /** Manual fine-tune on top of realWidthM (1 = as entered, 0.5 = half size). */
  scaleFactor: number;
  offsetX: number;
  offsetZ: number;
  /** Rotation about the vertical axis, degrees. */
  rotationDeg: number;
  /** 0.1 - 1; a line drawing sits better slightly transparent over a textured ground. */
  opacity: number;
  /** Height above the ground plane, in centimetres (avoids z-fighting). */
  liftCm: number;
}

export const DEFAULT_SITE_PLAN_TRANSFORM: SitePlanTransform = {
  realWidthM: 30,
  scaleFactor: 1,
  offsetX: 0,
  offsetZ: 0,
  rotationDeg: 0,
  opacity: 0.9,
  liftCm: 2,
};

/** Placed size in metres, from the drawing's pixel aspect ratio. */
export function sitePlanSize(
  imageWidthPx: number,
  imageHeightPx: number,
  transform: SitePlanTransform,
): { width: number; depth: number } {
  const width = Math.max(0.01, transform.realWidthM * transform.scaleFactor);
  const ratio = imageWidthPx > 0 && imageHeightPx > 0 ? imageHeightPx / imageWidthPx : 1;
  return { width, depth: width * ratio };
}

/** Millimetres of real ground per image pixel - the honest readout of the current scale. */
export function mmPerPixel(imageWidthPx: number, transform: SitePlanTransform): number {
  if (imageWidthPx <= 0) return 0;
  return (transform.realWidthM * transform.scaleFactor * 1000) / imageWidthPx;
}

function disposeSitePlanMesh(mesh: Mesh): void {
  mesh.dispose(false, true);
}

export function disposeSitePlan(scene: Scene): void {
  const mesh = scene.getMeshByName(SITE_PLAN_MESH_NAME) as Mesh | null;
  if (mesh) disposeSitePlanMesh(mesh);
}

/**
 * Creates or updates the plan mesh. Called on every transform change, so it is written to
 * be cheap: the mesh is only rebuilt when the drawing itself changes, otherwise only its
 * transform/scaling/material alpha are touched.
 */
export function syncSitePlan(
  scene: Scene,
  sourceUrl: string,
  imageWidthPx: number,
  imageHeightPx: number,
  transform: SitePlanTransform,
  visible: boolean,
): Mesh | null {
  if (!sourceUrl || imageWidthPx <= 0 || imageHeightPx <= 0) return null;

  const { width, depth } = sitePlanSize(imageWidthPx, imageHeightPx, transform);
  let mesh = scene.getMeshByName(SITE_PLAN_MESH_NAME) as Mesh | null;

  // A different drawing (or an edited one) gets a fresh mesh - the texture is baked into
  // the material, so there is no reliable way to swap the url in place.
  if (mesh && (mesh.metadata as { source?: string } | undefined)?.source !== sourceUrl) {
    disposeSitePlanMesh(mesh);
    mesh = null;
  }

  if (!mesh) {
    // Unit-sized ground, resized through scaling, so a scale change never rebuilds geometry.
    mesh = MeshBuilder.CreateGround(SITE_PLAN_MESH_NAME, { width: 1, height: 1 }, scene);
    mesh.isPickable = false; // clicks fall through to the floor/model underneath
    mesh.receiveShadows = false;
    mesh.renderingGroupId = 0;
    mesh.metadata = { source: sourceUrl, isSitePlan: true };

    const material = new StandardMaterial(SITE_PLAN_MATERIAL_NAME, scene);
    // Unlit: a scanned drawing has its own colours and must not be tinted by the scene's
    // sun/sky, otherwise a white sheet turns grey and the green/red plots stop matching.
    material.disableLighting = true;
    material.emissiveColor = Color3.Black();
    material.backFaceCulling = false;
    const texture = new Texture(sourceUrl, scene, true, false, Texture.TRILINEAR_SAMPLINGMODE);
    texture.hasAlpha = true;
    material.diffuseTexture = texture;
    mesh.material = material;
  }

  mesh.scaling.set(width, 1, depth);
  mesh.position.set(transform.offsetX, Math.max(0, transform.liftCm) / 100, transform.offsetZ);
  mesh.rotation.y = (transform.rotationDeg * Math.PI) / 180;
  const material = mesh.material as StandardMaterial | null;
  if (material) material.alpha = Math.min(1, Math.max(0.05, transform.opacity));
  mesh.isVisible = visible;
  return mesh;
}

/** Centre of the loaded model on the ground plane (metres), or null when the scene is empty. */
export function modelGroundCentre(scene: Scene): { x: number; z: number; width: number; depth: number } | null {
  const ignored = /^(ground|floor|preview_|measurement_|measure_|annotation_|hotspot_|fixture_|swatch_|ambient_|cursor_|collab_)/i;
  const meshes = scene.meshes.filter(
    (m) =>
      m.name !== SITE_PLAN_MESH_NAME &&
      !!m.name &&
      !ignored.test(m.name) &&
      !/skybox/i.test(m.name) &&
      m.getTotalVertices() > 0 &&
      m.isEnabled(),
  );
  if (meshes.length === 0) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const mesh of meshes) {
    const bb = mesh.getBoundingInfo().boundingBox;
    minX = Math.min(minX, bb.minimumWorld.x);
    maxX = Math.max(maxX, bb.maximumWorld.x);
    minZ = Math.min(minZ, bb.minimumWorld.z);
    maxZ = Math.max(maxZ, bb.maximumWorld.z);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minZ)) return null;
  return {
    x: (minX + maxX) / 2,
    z: (minZ + maxZ) / 2,
    width: maxX - minX,
    depth: maxZ - minZ,
  };
}
