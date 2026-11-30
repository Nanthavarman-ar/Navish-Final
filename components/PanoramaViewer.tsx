import React, { useEffect, useRef } from 'react';
import {
  ArcRotateCamera,
  Color3,
  Color4,
  CubeTexture,
  DynamicTexture,
  Engine,
  MeshBuilder,
  PointerEventTypes,
  Scene,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import { X } from 'lucide-react';
import { Button } from './ui/button';
import type { PanoramaView, PanoramaViewMeta } from './utils/panorama';

interface PanoramaViewerProps {
  view: PanoramaView;
  /** All viewpoints, used for the "next room" markers and the bottom strip. */
  views: PanoramaViewMeta[];
  onNavigate: (id: string) => void;
  onClose: () => void;
}

const markerLabel = (text: string) => text.slice(0, 22) || 'View';

/**
 * Full-screen 360° viewer: the six captured faces as a skybox you stand inside, with a
 * marker pointing at every other viewpoint. Dragging (or one finger on a phone) turns the
 * view, and tapping a marker walks to that room.
 */
export default function PanoramaViewer({ view, views, onNavigate, onClose }: PanoramaViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const engine = new Engine(canvas, true, { preserveDrawingBuffer: false, stencil: false }, true);
    const scene = new Scene(engine);
    scene.clearColor = new Color4(0, 0, 0, 1);

    let cube: CubeTexture | null = null;
    try {
      cube = CubeTexture.CreateFromImages(view.faces, scene, false);
      scene.createDefaultSkybox(cube, false, 1000, 0);
    } catch (error) {
      console.error('Panorama skybox failed:', error);
    }

    const camera = new ArcRotateCamera('pano-camera', -Math.PI / 2, Math.PI / 2, 1, Vector3.Zero(), scene);
    camera.fov = 1.15;
    camera.minZ = 0.01;
    // Locked radius: this is a look-around view, not a walk-around one.
    camera.lowerRadiusLimit = 1;
    camera.upperRadiusLimit = 1;
    camera.panningSensibility = 0;
    camera.wheelDeltaPercentage = 0;
    camera.attachControl(canvas, true);

    // Direction markers to every other captured viewpoint, placed in the same world
    // directions the cube faces were captured from, so they land in the right spot.
    const markerMeshes = views
      .filter((other) => other.id !== view.id)
      .map((other) => {
        const dx = other.position.x - view.position.x;
        const dz = other.position.z - view.position.z;
        const length = Math.hypot(dx, dz) || 1;
        const direction = new Vector3(dx / length, -0.12, dz / length);

        const plane = MeshBuilder.CreatePlane(`pano-marker-${other.id}`, { width: 0.62, height: 0.31 }, scene);
        plane.position = direction.scale(4);
        plane.billboardMode = 7; // BILLBOARDMODE_ALL - keep the label facing the viewer
        plane.metadata = { panoramaId: other.id };

        const texture = new DynamicTexture(
          `pano-label-${other.id}`,
          { width: 512, height: 256 },
          scene,
          true,
        );
        const ctx = texture.getContext() as unknown as CanvasRenderingContext2D;
        ctx.clearRect(0, 0, 512, 256);
        ctx.fillStyle = 'rgba(9, 16, 28, 0.82)';
        ctx.beginPath();
        // Older Safari has no roundRect - a plain panel still reads fine there.
        if (typeof ctx.roundRect === 'function') ctx.roundRect(12, 12, 488, 232, 28);
        else ctx.rect(12, 12, 488, 232);
        ctx.fill();
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.9)';
        ctx.lineWidth = 6;
        ctx.stroke();
        ctx.fillStyle = '#e6fbff';
        ctx.font = '600 58px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(markerLabel(other.name), 256, 128);
        texture.update();
        texture.hasAlpha = true;

        const material = new StandardMaterial(`pano-label-mat-${other.id}`, scene);
        material.diffuseTexture = texture;
        material.emissiveTexture = texture;
        material.emissiveColor = Color3.White();
        material.disableLighting = true;
        material.backFaceCulling = false;
        material.useAlphaFromDiffuseTexture = true;
        plane.material = material;
        plane.isPickable = true;
        return plane;
      });

    const pointerObserver = scene.onPointerObservable.add((info) => {
      if (info.type !== PointerEventTypes.POINTERTAP) return;
      const picked = info.pickInfo?.pickedMesh;
      const id = (picked?.metadata as { panoramaId?: string } | undefined)?.panoramaId;
      if (id) navigateRef.current(id);
    });

    engine.runRenderLoop(() => scene.render());
    const resize = () => engine.resize();
    window.addEventListener('resize', resize);

    return () => {
      window.removeEventListener('resize', resize);
      scene.onPointerObservable.remove(pointerObserver);
      markerMeshes.forEach((mesh) => mesh.dispose(false, true));
      cube?.dispose();
      scene.dispose();
      engine.dispose();
    };
  }, [view, views]);

  return (
    <div className="fixed inset-0 z-[60] flex flex-col bg-black/95" role="dialog" aria-modal="true" aria-label={`360 view: ${view.name}`}>
      <div className="flex items-center justify-between gap-3 px-4 py-3 text-white">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{view.name}</p>
          <p className="text-[11px] text-slate-400">Drag to look around · tap a marker to move to another room</p>
        </div>
        <Button size="sm" variant="ghost" className="h-9 w-9 p-0 text-white" onClick={onClose} aria-label="Close 360 view">
          <X className="h-5 w-5" />
        </Button>
      </div>

      <div className="relative min-h-0 flex-1">
        <canvas ref={canvasRef} className="h-full w-full touch-none outline-hidden" />
      </div>

      {views.length > 1 && (
        <div className="flex gap-2 overflow-x-auto px-4 py-3">
          {views.map((other) => (
            <button
              key={other.id}
              type="button"
              onClick={() => onNavigate(other.id)}
              className={`shrink-0 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                other.id === view.id
                  ? 'border-cyan-400 bg-cyan-400/20 text-cyan-200'
                  : 'border-slate-700 bg-slate-900/80 text-slate-300 hover:border-slate-500'
              }`}
            >
              {other.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
