import React, { useCallback, useEffect, useState } from 'react';
import type { Engine, Scene } from '@babylonjs/core';
import { Camera, Eye, Loader2, Trash2, X } from 'lucide-react';
import { Button } from './ui/button';
import { showToast } from './utils/toast';
import { usePanelStack } from '../hooks/usePanelStack';
import PanoramaViewer from './PanoramaViewer';
import {
  capturePanorama,
  compressFaces,
  faceSizesKb,
  PANORAMA_FACE_TIGHT_CHARS,
  type PanoramaView,
  type PanoramaViewMeta,
} from './utils/panorama';
import {
  deletePanorama,
  fetchPanorama,
  listPanoramas,
  publishPanorama,
  PanoramaTooLargeError,
  verifyPanoramaSaved,
} from './BabylonWorkspace/panoramaRemote';

interface PanoramaPanelProps {
  engine: Engine | null;
  scene: Scene | null;
  modelId: string;
  /** Capturing and saving is admin-only; clients just open what was published. */
  isAdmin: boolean;
  onClose: () => void;
}

/**
 * 360° tour - capture viewpoints in the workspace, then look around inside them.
 *
 * A viewpoint is saved per model, so the client link can walk the same tour: the studio
 * captures once from where the client should stand, and the client opens it on a phone
 * and turns around, without a headset or a separate hosting account.
 */
export default function PanoramaPanel({ engine, scene, modelId, isAdmin, onClose }: PanoramaPanelProps) {
  const { ref: panelRef, style: panelStyle } = usePanelStack('top-right');
  // 'default-model' is the workspace placeholder for "no model is open yet" - captures
  // saved under it would belong to no client link at all, which read as "the 360 tour is
  // only UI, nothing I capture ever shows up".
  const hasModel = !!modelId && modelId !== 'default-model';
  const [views, setViews] = useState<PanoramaViewMeta[]>([]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [active, setActive] = useState<PanoramaView | null>(null);
  // Faces captured in this session, so reopening a view you just shot needs no download.
  const localViews = React.useRef(new Map<string, PanoramaView>());

  useEffect(() => {
    if (!hasModel) return;
    const controller = new AbortController();
    listPanoramas(modelId, controller.signal)
      .then((list) => setViews(list))
      .catch(() => {
        if (!controller.signal.aborted) setViews([]);
      });
    return () => controller.abort();
  }, [modelId, hasModel]);

  const capture = useCallback(async () => {
    // engineRef can still be null on the first frames even though the scene is live, so
    // fall back to the scene's own engine instead of refusing to capture.
    const renderEngine = engine ?? (scene?.getEngine() as Engine | undefined) ?? null;
    if (!renderEngine || !scene) {
      showToast.error('No scene ready', 'Load a model first, then stand where the client should stand.');
      return;
    }
    if (isAdmin && !hasModel) {
      showToast.error('Open the model first', 'Choose the project you are capturing, so the views are saved to its client link.');
      return;
    }
    setBusy(true);
    try {
      const view = await capturePanorama(renderEngine, scene, name || `View ${views.length + 1}`);
      const meta = { id: view.id, name: view.name, position: view.position, yawDeg: view.yawDeg };
      localViews.current.set(view.id, view);
      setName('');
      setActive(view);
      if (isAdmin && hasModel) {
        // Every stage of the save is logged with the numbers that decide it (model, body
        // size, face sizes, HTTP status), because "capture happens but no viewpoint is
        // listed" gave nothing to go on.
        console.info('[panorama] publish', {
          modelId,
          id: view.id,
          bodyKb: Math.round(JSON.stringify({ modelId, view }).length / 1024),
          faceKb: faceSizesKb(view.faces),
        });
        let toPublish = view;
        try {
          let result: Awaited<ReturnType<typeof publishPanorama>>;
          try {
            result = await publishPanorama(modelId, toPublish);
          } catch (error) {
            if (!(error instanceof PanoramaTooLargeError)) throw error;
            // The faces were too big for the server to store. Squeeze them harder and send
            // once more rather than losing the capture.
            console.warn('[panorama] faces rejected as too large, compressing further:', error.message);
            const tighter: PanoramaView = {
              ...view,
              faces: await compressFaces(view.faces, PANORAMA_FACE_TIGHT_CHARS),
            };
            console.info('[panorama] retry', { faceKb: faceSizesKb(tighter.faces) });
            toPublish = tighter;
            localViews.current.set(view.id, tighter);
            result = await publishPanorama(modelId, tighter);
          }

          // Read the view back from the server - that is what the client link will read. A
          // 200 response alone used to be enough to claim success, which is how a save that
          // never landed still looked saved until the panel was reopened.
          const saved = await listPanoramas(modelId).catch(() => null);
          const landed =
            saved !== null
              ? saved.some((row) => row.id === view.id)
              : await verifyPanoramaSaved(modelId, view.id).catch(() => false);
          console.info('[panorama] publish result', {
            id: view.id,
            bodyKb: Math.round(result.bytes / 1024),
            listed: saved ? saved.length : 'unavailable',
            landed,
          });
          if (!landed) {
            throw new Error(
              `The server accepted the view (${Math.round(result.bytes / 1024)} KB) but it is not in this model's tour list`,
            );
          }
          setViews(saved ?? [...views, meta]);
          showToast.success('360 view saved', 'Your client link can open this tour now.');
        } catch (error) {
          // Keep the capture usable for this session instead of discarding it - a failed save
          // looked identical to a capture that never happened.
          console.error('[panorama] save failed:', error);
          localViews.current.set(view.id, toPublish);
          setViews((prev) => (prev.some((v) => v.id === view.id) ? prev : [...prev, meta]));
          showToast.error(
            'Captured, but not saved to the tour',
            error instanceof Error ? error.message : 'The view is only in this browser for now',
          );
        }
      } else {
        setViews((prev) => (prev.some((v) => v.id === view.id) ? prev : [...prev, meta]));
        showToast.info('360 view captured', 'Preview only - sign in as an admin to save it to the client link.');
      }
    } catch (error) {
      console.error('Panorama capture failed:', error);
      showToast.error('Could not capture the view', error instanceof Error ? error.message : undefined);
    } finally {
      setBusy(false);
    }
  }, [engine, scene, name, views, isAdmin, hasModel, modelId]);

  const openView = useCallback(
    async (id: string) => {
      const local = localViews.current.get(id);
      if (local) {
        setActive(local);
        return;
      }
      if (!hasModel) return;
      setLoadingId(id);
      try {
        const view = await fetchPanorama(modelId, id);
        if (!view) {
          showToast.error('That view could not be loaded');
          return;
        }
        localViews.current.set(id, view);
        setActive(view);
      } catch (error) {
        console.error('Panorama load failed:', error);
        showToast.error('Could not open the 360 view', error instanceof Error ? error.message : undefined);
      } finally {
        setLoadingId(null);
      }
    },
    [modelId, hasModel],
  );

  const removeView = useCallback(
    async (id: string) => {
      if (!modelId) return;
      if (!confirm('Remove this 360 viewpoint from the tour?')) return;
      try {
        await deletePanorama(modelId, id);
        localViews.current.delete(id);
        setViews((prev) => prev.filter((v) => v.id !== id));
        showToast.success('Viewpoint removed');
      } catch (error) {
        showToast.error('Could not remove the viewpoint', error instanceof Error ? error.message : undefined);
      }
    },
    [modelId],
  );

  return (
    <>
      <div
        ref={panelRef}
        style={panelStyle}
        className="nz-toolcard fixed right-4 z-50 w-96 max-w-[92vw] max-h-[85vh] flex flex-col pointer-events-auto overflow-hidden"
      >
        <div className="nz-toolcard-head shrink-0">
          <span className="nz-toolcard-title">
            <span className="nz-toolcard-dot" /> 360° tour
            <span className="nz-toolcard-hint">look around inside</span>
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 w-7 p-0 text-slate-400 hover:text-white"
            onClick={onClose}
            aria-label="Close 360 tour"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-slate-200">
          <p className="text-xs text-slate-400">
            {isAdmin
              ? 'Stand where the client should stand, capture that spot, and they can turn around inside it on a phone - no headset, no app. Saved views travel with the client link.'
              : 'Pick a room below, then drag on the picture to look around - just like standing inside. Works on your phone, nothing to install.'}
          </p>

          {isAdmin ? (
            <div className="space-y-2">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={`View ${views.length + 1} (e.g. Living room)`}
                className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1.5 text-sm text-white outline-hidden focus:border-cyan-400"
              />
              <Button
                className="w-full bg-linear-to-r from-cyan-500 to-blue-500 hover:from-cyan-400 hover:to-blue-400"
                disabled={busy || !hasModel}
                onClick={() => void capture()}
              >
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Camera className="mr-2 h-4 w-4" />}
                {busy ? 'Capturing six faces...' : 'Capture this view'}
              </Button>
              <p className="text-[11px] text-slate-500">
                Move the camera to eye height first. The capture uses the current position and takes a second or two.
              </p>
            </div>
          ) : null}

          <div className="space-y-1.5">
            <p className="text-[11px] uppercase tracking-[0.16em] text-slate-500">
              {isAdmin ? `Viewpoints (${views.length})` : 'Rooms & views'}
            </p>
            {views.length === 0 && (
              <p className="rounded-md border border-slate-700 bg-slate-800/50 px-3 py-3 text-xs text-slate-400">
                {!isAdmin
                  ? 'The 360° tour for this project is not ready yet - please check back, or ask us for a walkthrough.'
                  : hasModel
                    ? 'No 360 views published for this model yet.'
                    : 'Open the model you want to capture first - each project keeps its own tour.'}
              </p>
            )}
            {views.map((view) => (
              <div
                key={view.id}
                className="flex items-center justify-between gap-2 rounded-md border border-slate-700 bg-slate-800/50 px-2 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate text-xs text-slate-200">{view.name}</span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 text-[11px]"
                  disabled={loadingId === view.id}
                  onClick={() => void openView(view.id)}
                >
                  {loadingId === view.id ? (
                    <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                  ) : (
                    <Eye className="mr-1 h-3 w-3" />
                  )}
                  Open
                </Button>
                {isAdmin && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 w-7 shrink-0 p-0 text-red-400 hover:text-red-300"
                    onClick={() => void removeView(view.id)}
                    aria-label={`Remove ${view.name}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {active && (
        <PanoramaViewer
          view={active}
          views={views}
          onNavigate={(id) => void openView(id)}
          onClose={() => setActive(null)}
        />
      )}
    </>
  );
}
