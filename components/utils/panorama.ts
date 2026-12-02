import { Engine, FreeCamera, Scene, Tools, Vector3, type Camera } from '@babylonjs/core';
// Side-effect import: patches the real implementation onto
// Tools.CreateScreenshotUsingRenderTargetAsync, which is otherwise a stub that always throws
// (same fix BeforeAfterPanel.tsx/DesignReportPanel.tsx already carry). Without it, capturing
// a 360 view only worked if one of those panels happened to be loaded first in the same
// browser session - opened on its own, every face render failed before it started.
import '@babylonjs/core/Misc/screenshotTools';

/**
 * 360° tour viewpoints.
 *
 * A viewpoint is six 90° renders taken from one spot in the model, in the order a cube
 * map expects ([+X, +Y, +Z, -X, -Y, -Z]). The viewer shows them as a skybox you can look
 * around inside, so a client can stand in a room on their phone and turn - no headset and
 * no extra hosting, because the images travel with the model's other saved data.
 */

export interface PanoramaView {
  id: string;
  name: string;
  position: { x: number; y: number; z: number };
  /** Camera heading at capture time, degrees (atan2(x, z)). */
  yawDeg: number;
  /** Six cube faces as data URLs, in [px, py, pz, nx, ny, nz] order. */
  faces: string[];
  updatedAt?: string;
}

export interface PanoramaViewMeta {
  id: string;
  name: string;
  position: { x: number; y: number; z: number };
  yawDeg: number;
  updatedAt?: string;
}

/** 720 px per face keeps six JPEG faces around 200 KB - small enough to save per viewpoint. */
export const PANORAMA_FACE_SIZE = 720;

// Cube face order + the camera rotation that looks down each one. A FreeCamera looks
// along +Z at rotation 0; +90° yaw turns it to +X, -90° pitch turns it up to +Y.
const FACE_ROTATIONS: Array<{ pitch: number; yaw: number }> = [
  { pitch: 0, yaw: Math.PI / 2 }, // +X
  { pitch: -Math.PI / 2, yaw: 0 }, // +Y
  { pitch: 0, yaw: 0 }, // +Z
  { pitch: 0, yaw: -Math.PI / 2 }, // -X
  { pitch: Math.PI / 2, yaw: 0 }, // -Y
  { pitch: 0, yaw: Math.PI }, // -Z
];

export function cameraPosition(camera: Camera): Vector3 {
  const global = (camera as unknown as { globalPosition?: Vector3 }).globalPosition;
  return global ? global.clone() : camera.position.clone();
}

export function cameraHeadingDeg(camera: Camera): number {
  const forward = (camera as unknown as { getForwardRay?: () => { direction: Vector3 } }).getForwardRay?.().direction;
  if (!forward) return 0;
  return (Math.atan2(forward.x, forward.z) * 180) / Math.PI;
}

export const newPanoramaId = () => `view_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;

/**
 * Renders the scene from one spot into six cube faces. Uses a throwaway FreeCamera with
 * exactly 90° FOV so the faces stitch without gaps, and leaves the viewer's own camera
 * untouched.
 */
export async function capturePanorama(
  engine: Engine,
  scene: Scene,
  name: string,
  options: { size?: number; id?: string } = {},
): Promise<PanoramaView> {
  const size = options.size ?? PANORAMA_FACE_SIZE;
  const source = scene.activeCamera;
  const position = source ? cameraPosition(source) : Vector3.Zero();
  const yawDeg = source ? cameraHeadingDeg(source) : 0;
  // Keep the current view's far plane so tall towers are not clipped mid-capture.
  const maxZ = source ? source.maxZ : 10000;

  const camera = new FreeCamera('__pano_capture__', position.clone(), scene);
  camera.fov = Math.PI / 2;
  camera.minZ = 0.05;
  camera.maxZ = maxZ;
  camera.inputs.clear();

  const faces: string[] = [];
  try {
    for (const rotation of FACE_ROTATIONS) {
      camera.rotation.set(rotation.pitch, rotation.yaw, 0);
      // Screenshot uses the engine's render target path, so post-processing (and the
      // skybox/IBL) are included exactly as the client sees them in the workspace.
      const face = await Tools.CreateScreenshotUsingRenderTargetAsync(
        engine,
        camera,
        { width: size, height: size },
        'image/jpeg',
        0.62,
      );
      faces.push(face);
    }
  } finally {
    camera.dispose();
  }

  return {
    id: options.id ?? newPanoramaId(),
    name: name.trim() || 'Viewpoint',
    position: { x: position.x, y: position.y, z: position.z },
    yawDeg,
    faces,
  };
}
