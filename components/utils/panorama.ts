import {
  Engine,
  FreeCamera,
  RenderTargetTexture,
  Scene,
  Texture,
  Vector3,
  type Camera,
} from '@babylonjs/core';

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

/**
 * What one saved face is allowed to weigh, in base64 characters (~105 KB of image), so a
 * whole six-face publish stays under ~850 KB. The server stores each face in its own row
 * and refuses anything over MAX_PANORAMA_FACE_CHARS (600k), so a capture that came back as
 * PNG, or of a very detailed scene, is re-encoded here instead of being sent and rejected.
 */
export const PANORAMA_FACE_TARGET_CHARS = 140_000;
/** Tighter ceiling used when the server still answers 413 to the first attempt. */
export const PANORAMA_FACE_TIGHT_CHARS = 80_000;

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

/** Progressively smaller JPEG re-encodes, used when a captured face is over budget. */
const FACE_SHRINK_STEPS: Array<{ size: number; quality: number }> = [
  { size: 720, quality: 0.6 },
  { size: 660, quality: 0.55 },
  { size: 600, quality: 0.5 },
  { size: 540, quality: 0.46 },
  { size: 480, quality: 0.42 },
  { size: 420, quality: 0.38 },
  { size: 360, quality: 0.34 },
];

function loadFace(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('A captured face could not be decoded for compression'));
    image.src = dataUrl;
  });
}

function renderFace(image: HTMLImageElement, size: number, quality: number): string | null {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, size, size);
  // Always JPEG on the way out: a PNG fallback from the screenshot path is what made a
  // single face several megabytes, and base64 inflates whatever it is by another third.
  return canvas.toDataURL('image/jpeg', quality);
}

/**
 * Brings each of the six faces under `targetChars` so the publish request is small enough
 * to actually land. Faces already small enough are left byte-for-byte as captured.
 */
export async function compressFaces(faces: string[], targetChars = PANORAMA_FACE_TARGET_CHARS): Promise<string[]> {
  const out: string[] = [];
  for (const face of faces) {
    if (face.length <= targetChars) {
      out.push(face);
      continue;
    }
    const image = await loadFace(face).catch(() => null);
    if (!image) {
      // Cannot decode it here - send it unchanged and let the server's own size check answer.
      out.push(face);
      continue;
    }
    // Keep the last candidate either way: if even the smallest step is still over budget,
    // the smallest one is the best chance the server has of accepting it.
    let smallest = face;
    for (const step of FACE_SHRINK_STEPS) {
      const candidate = renderFace(image, step.size, step.quality);
      if (!candidate) break;
      smallest = candidate;
      if (candidate.length <= targetChars) break;
    }
    out.push(smallest);
  }
  return out;
}

/** Sizes of the six faces in KB, for the publish log line. */
export function faceSizesKb(faces: string[]): number[] {
  return faces.map((face) => Math.round(face.length / 1024));
}

/**
 * Faces are rendered into an off-screen target by hand and read straight back.
 *
 * This used to go through Tools.CreateScreenshotUsingRenderTargetAsync, which only finishes
 * inside the engine's frame loop: it waits on engine.onEndFrameObservable. That loop stops
 * while the browser window is not focused, and the helper's readiness retry hands over as
 * soon as its check passes, so the promise never settled - the panel sat on "Capturing six
 * faces..." and no face was ever produced ("it captures but nothing ever appears").
 * Rendering the target directly has no frame-loop dependency: render, read, repeat.
 */
const FACE_RENDER_TIMEOUT_MS = 10_000;

async function waitForFaceReady(camera: FreeCamera): Promise<void> {
  const deadline = Date.now() + FACE_RENDER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // Only the camera is checked here: renderTarget.isReadyForRendering() runs a whole
    // prepare/init/finish cycle of its own, and doing that before rendering left the target
    // cleared instead of drawn (verified in a headless test: with the check, every face came
    // back empty; without it, all six faces render).
    if (camera.isReady(true)) return;
    await new Promise((resolve) => setTimeout(resolve, 16));
  }
  throw new Error('A 360 face took too long to render - try again once the model has finished loading');
}

/** Pixel buffer -> JPEG face. WebGL hands pixels back bottom row first, so rows are flipped. */
function encodeFace(pixels: Uint8Array, size: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser cannot encode the captured faces');
  const image = context.createImageData(size, size);
  const rowBytes = size * 4;
  for (let row = 0; row < size; row++) {
    image.data.set(
      pixels.subarray((size - 1 - row) * rowBytes, (size - row) * rowBytes),
      row * rowBytes,
    );
  }
  // A render target's alpha can come back as 0; a JPEG has no alpha channel, so those
  // pixels would encode as solid black (six pitch-black faces - "captured but nothing
  // shows"). The faces are opaque images, so make every pixel opaque.
  for (let index = 3; index < image.data.length; index += 4) {
    image.data[index] = 255;
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.62);
}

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

  // The engine is only kept in the signature for callers that already hold it; the faces
  // are rendered through the scene's own off-screen target, so it is not needed here.
  void engine;

  // Options object, not positional arguments: the sixth positional parameter is the pixel
  // DATA TYPE, so passing the sampling mode there made a half-float target whose read-back
  // bytes were meaningless (six identical, near-black faces).
  const rtt = new RenderTargetTexture('__pano_capture__', { width: size, height: size }, scene, {
    generateMipMaps: false,
    samplingMode: Texture.BILINEAR_SAMPLINGMODE,
  });
  rtt.activeCamera = camera;
  rtt.renderList = scene.meshes.slice();

  const rawFaces: string[] = [];
  try {
    await waitForFaceReady(camera);
    for (const rotation of FACE_ROTATIONS) {
      camera.rotation.set(rotation.pitch, rotation.yaw, 0);
      camera.getViewMatrix(true);
      scene.incrementRenderId();
      scene.resetCachedMaterial();
      rtt.render();
      const pixels = await rtt.readPixels(0, 0, null, false);
      if (!pixels) throw new Error('The renderer returned an empty 360 face');
      rawFaces.push(
        encodeFace(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength), size),
      );
    }
  } finally {
    rtt.dispose();
    camera.dispose();
  }

  // The six faces are the whole publish payload, so they are squeezed here - before the
  // request - rather than being sent and refused for size.
  const faces = await compressFaces(rawFaces);

  return {
    id: options.id ?? newPanoramaId(),
    name: name.trim() || 'Viewpoint',
    position: { x: position.x, y: position.y, z: position.z },
    yawDeg,
    faces,
  };
}
