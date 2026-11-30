import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Scene } from '@babylonjs/core';
import {
  X,
  Upload,
  Crosshair,
  Eye,
  EyeOff,
  RotateCcw,
  Trash2,
  Loader2,
  PenLine,
  Undo2,
  Check,
  Save,
  SquareStack,
  Mail,
} from 'lucide-react';
import { Button } from './ui/button';
import { showToast } from './utils/toast';
import { usePanelStack } from '../hooks/usePanelStack';
import {
  DEFAULT_SITE_PLAN_TRANSFORM,
  disposeSitePlan,
  mmPerPixel,
  modelGroundCentre,
  sitePlanSize,
  syncSitePlan,
  type SitePlanTransform,
} from './utils/sitePlan';
import {
  PLOT_COLORS,
  PLOT_STATUS_LABEL,
  formatPlotArea,
  formatPlotAreaAre,
  newPlotId,
  paintPlotOverlay,
  pointInPolygon,
  polygonAreaSqm,
  toStorableImage,
  type Plot,
  type PlotMapConfig,
  type PlotPoint,
  type PlotStatus,
} from './utils/plotMap';
import { fetchPublishedPlotMap, publishPlotMap } from './BabylonWorkspace/plotMapRemote';
import { CONTACT_EMAIL, formatPrice, formatPriceFull } from './BabylonWorkspace/unitsData';

interface SitePlanPanelProps {
  scene: Scene;
  modelId: string;
  /** Editing (drawing plots, publishing) is admin-only; clients get a read-only map. */
  isAdmin: boolean;
  onClose: () => void;
}

interface Drawing {
  url: string;
  width: number;
  height: number;
  name: string;
  /** Object URLs must be revoked; loaded/PDF drawings are data URLs. */
  revoke: boolean;
}

const MAX_PDF_RENDER_PX = 2400;

const STATUS_TEXT: Record<PlotStatus, string> = {
  available: 'Available now',
  reserved: 'Booked / reserved',
  sold: 'Sold',
};

/** Plain-language mail link from a plot card - no forms for a buyer to fill. */
const plotEnquiryHref = (plot: Plot): string => {
  const subject = `Enquiry: plot ${plot.number || 'on the layout'}`;
  const body =
    `Hello,\n\nI would like to know more about plot ${plot.number || ''}.\n` +
    `Size: ${formatPlotArea(plot.areaSqm)}\n` +
    `Price: ${plot.price > 0 ? formatPriceFull(plot.price) : 'price on request'}\n\n` +
    `Please call me at:\n`;
  return `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
};
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const num = (value: string, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

async function readImageFile(file: File): Promise<Drawing> {
  const url = URL.createObjectURL(file);
  try {
    const size = await new Promise<{ width: number; height: number }>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => reject(new Error('That image could not be decoded'));
      img.src = url;
    });
    if (size.width < 2 || size.height < 2) throw new Error('That image is empty');
    return { url, width: size.width, height: size.height, name: file.name, revoke: true };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function renderPdfFirstPage(file: File): Promise<Drawing> {
  const [pdfjsLib, workerUrlModule] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.mjs?url'),
  ]);
  pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrlModule.default;

  const bytes = new Uint8Array(await file.arrayBuffer());
  const pdfDocument = await pdfjsLib.getDocument({ data: bytes }).promise;
  const page = await pdfDocument.getPage(1);
  const natural = page.getViewport({ scale: 1 });
  const scale = MAX_PDF_RENDER_PX / Math.max(natural.width, natural.height);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create a canvas to render the PDF page');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;

  return {
    url: canvas.toDataURL('image/png'),
    width: canvas.width,
    height: canvas.height,
    name: file.name.replace(/\.pdf$/i, '') + ' (page 1)',
    revoke: false,
  };
}

/**
 * Site plan - the layout sheet on the ground, and the plots on it.
 *
 * Drawing tab: calibrate one real width so the sheet sits at true scale, then place it.
 * Plots tab: trace each plot on the sheet, give it the number printed on it, its price and
 * availability. Published per model, so the client link opens the same plot map, the same
 * colours and the same prices - clickable, with area in m² and are.
 */
export default function SitePlanPanel({ scene, modelId, isAdmin, onClose }: SitePlanPanelProps) {
  const { ref: panelRef, style: panelStyle } = usePanelStack('top-right');
  // Clients open straight onto the plots; only the admin needs the calibration tab first.
  const [tab, setTab] = useState<'drawing' | 'plots'>(isAdmin ? 'drawing' : 'plots');
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [transform, setTransform] = useState<SitePlanTransform>(DEFAULT_SITE_PLAN_TRANSFORM);
  const [visible, setVisible] = useState(true);
  const [busy, setBusy] = useState(false);
  const [plots, setPlots] = useState<Plot[]>([]);
  const [draft, setDraft] = useState<PlotPoint[]>([]);
  const [drawingMode, setDrawingMode] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<'idle' | 'loading' | 'saving' | 'saved' | 'error'>('idle');
  const [syncMessage, setSyncMessage] = useState('');
  const [dirty, setDirty] = useState(false);
  /** Painted sheet (drawing + polygons) shown in the panel, kept in state so it repaints. */
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const drawingRef = useRef<Drawing | null>(null);
  const transformRef = useRef(transform);
  const plotsRef = useRef(plots);
  const overlayRef = useRef<{ dataUrl: string; width: number; height: number } | null>(null);
  const paintVersion = useRef(0);
  drawingRef.current = drawing;
  transformRef.current = transform;
  plotsRef.current = plots;

  const patch = useCallback((changes: Partial<SitePlanTransform>) => {
    setTransform((prev) => ({ ...prev, ...changes }));
  }, []);

  const replaceDrawing = useCallback((next: Drawing | null) => {
    setDrawing((prev) => {
      if (prev?.revoke) URL.revokeObjectURL(prev.url);
      return next;
    });
    overlayRef.current = null;
    setPreviewUrl(null);
  }, []);

  // Load the published plot map for this model (admin and client alike).
  useEffect(() => {
    if (!modelId) return;
    const controller = new AbortController();
    setSyncState('loading');
    fetchPublishedPlotMap(modelId, controller.signal)
      .then((config) => {
        if (controller.signal.aborted) return;
        // Nothing published (or a map cleared by the admin): stay empty, never a broken
        // image element pretending a sheet exists.
        if (!config || !config.image) {
          setSyncState('idle');
          return;
        }
        replaceDrawing({
          url: config.image,
          width: config.imageWidthPx,
          height: config.imageHeightPx,
          name: 'Published site plan',
          revoke: false,
        });
        setPlots(config.plots);
        setTransform((prev) => ({
          ...prev,
          realWidthM: config.realWidthM,
          offsetX: config.transform.offsetX,
          offsetZ: config.transform.offsetZ,
          rotationDeg: config.transform.rotationDeg,
        }));
        setDirty(false);
        setSyncState('saved');
        setSyncMessage('Loaded the published plot map');
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSyncState('idle');
          setSyncMessage('');
        }
      });
    return () => controller.abort();
  }, [modelId, replaceDrawing]);

  // The 3D sheet: drawing + polygons baked into one texture, so a plot looks identical in
  // the panel and on the ground.
  useEffect(() => {
    if (!drawing) return;
    const version = ++paintVersion.current;
    let cancelled = false;
    const config = {
      realWidthM: transformRef.current.realWidthM,
      imageWidthPx: drawing.width,
      imageHeightPx: drawing.height,
      plots,
    };
    paintPlotOverlay(drawing.url, config, { draft, selectedId, maxPx: 2400 })
      .then((painted) => {
        if (cancelled || version !== paintVersion.current) return;
        overlayRef.current = painted;
        setPreviewUrl(painted.dataUrl);
        syncSitePlan(scene, painted.dataUrl, drawing.width, drawing.height, transformRef.current, visible);
      })
      .catch((error) => console.error('Plot map paint failed:', error));
    return () => {
      cancelled = true;
    };
    // Transform changes are applied by the effect below without repainting the sheet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, drawing, plots, draft, selectedId]);

  useEffect(() => {
    if (!drawing) return;
    const source = overlayRef.current?.dataUrl ?? drawing.url;
    syncSitePlan(scene, source, drawing.width, drawing.height, transform, visible);
  }, [scene, drawing, transform, visible]);

  useEffect(() => {
    return () => {
      disposeSitePlan(scene);
      const current = drawingRef.current;
      if (current?.revoke) URL.revokeObjectURL(current.url);
    };
  }, [scene]);

  const markDirty = () => {
    setDirty(true);
    setSyncState('idle');
    setSyncMessage('');
  };

  const loadDrawing = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      const next = isPdf ? await renderPdfFirstPage(file) : await readImageFile(file);
      replaceDrawing(next);
      const centre = modelGroundCentre(scene);
      if (centre) patch({ offsetX: centre.x, offsetZ: centre.z });
      setVisible(true);
      setTab('drawing');
      markDirty();
      showToast.success('Drawing placed on site', 'Set the real width, then trace plots in the Plots tab.');
    } catch (error) {
      console.error('Site plan load failed:', error);
      showToast.error('Could not read that drawing', error instanceof Error ? error.message : undefined);
    } finally {
      setBusy(false);
    }
  };

  const centreUnderModel = () => {
    const centre = modelGroundCentre(scene);
    if (!centre) {
      showToast.warning('No model in this scene yet', 'Load a model first, then centre the drawing under it.');
      return;
    }
    patch({ offsetX: centre.x, offsetZ: centre.z });
    markDirty();
    showToast.success('Drawing centred under the building');
  };

  const resetTransform = () => {
    setTransform({ ...DEFAULT_SITE_PLAN_TRANSFORM });
    setVisible(true);
    markDirty();
  };

  const removeDrawing = () => {
    replaceDrawing(null);
    setPlots([]);
    setDraft([]);
    setSelectedId(null);
    setDirty(true);
    disposeSitePlan(scene);
    showToast.info('Drawing removed');
  };

  const toggleShow = () => {
    setVisible((v) => !v);
  };

  // --- plots -------------------------------------------------------------

  const handleSheetClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!drawing) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const point: PlotPoint = {
      x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1),
    };

    if (drawingMode) {
      setDraft((prev) => [...prev, point]);
      return;
    }
    // View mode: pick the smallest plot under the pointer (nested plots stay reachable).
    const hit = [...plots]
      .filter((plot) => pointInPolygon(point, plot.points))
      .sort((a, b) => a.areaSqm - b.areaSqm)[0];
    setSelectedId(hit?.id ?? null);
  };

  const finishPlot = () => {
    if (!drawing || draft.length < 3) {
      showToast.warning('A plot needs at least 3 corners');
      return;
    }
    const areaSqm = polygonAreaSqm(draft, {
      realWidthM: transform.realWidthM,
      imageWidthPx: drawing.width,
      imageHeightPx: drawing.height,
    });
    const plot: Plot = {
      id: newPlotId(),
      number: String(plots.length + 1),
      points: draft,
      areaSqm: Number(areaSqm.toFixed(1)),
      price: 0,
      status: 'available',
    };
    setPlots((prev) => [...prev, plot]);
    setSelectedId(plot.id);
    setDraft([]);
    setDrawingMode(false);
    markDirty();
  };

  const updatePlot = (id: string, changes: Partial<Plot>) => {
    setPlots((prev) => prev.map((plot) => (plot.id === id ? { ...plot, ...changes } : plot)));
    markDirty();
  };

  const deletePlot = (id: string) => {
    setPlots((prev) => prev.filter((plot) => plot.id !== id));
    if (selectedId === id) setSelectedId(null);
    markDirty();
  };

  const recalcAreas = () => {
    if (!drawing) return;
    setPlots((prev) =>
      prev.map((plot) => ({
        ...plot,
        areaSqm: Number(
          polygonAreaSqm(plot.points, {
            realWidthM: transform.realWidthM,
            imageWidthPx: drawing.width,
            imageHeightPx: drawing.height,
          }).toFixed(1),
        ),
      })),
    );
    setDirty(true);
    showToast.success('Areas recalculated from the current scale');
  };

  const savePlotMap = async () => {
    if (!drawing) {
      showToast.warning('Upload a drawing first');
      return;
    }
    if (!modelId) {
      showToast.error('No model selected', 'Open a model from Admin → Models, then publish its plot map.');
      return;
    }
    setSyncState('saving');
    setSyncMessage('Publishing...');
    try {
      const stored = await toStorableImage(drawing.url);
      // Publish the size the admin is actually looking at (including the scale nudge),
      // and recompute the areas from the polygons against that same width - otherwise a
      // client would see a sheet at a different scale with the old areas on it.
      const effectiveWidthM = transform.realWidthM * transform.scaleFactor;
      const publishPlots = plots.map((plot) => ({
        ...plot,
        areaSqm: Number(
          polygonAreaSqm(plot.points, {
            realWidthM: effectiveWidthM,
            imageWidthPx: drawing.width,
            imageHeightPx: drawing.height,
          }).toFixed(1),
        ),
      }));
      const config: PlotMapConfig = {
        version: 1,
        realWidthM: effectiveWidthM,
        imageWidthPx: stored.width,
        imageHeightPx: stored.height,
        image: stored.dataUrl,
        plots: publishPlots,
        transform: {
          offsetX: transform.offsetX,
          offsetZ: transform.offsetZ,
          rotationDeg: transform.rotationDeg,
        },
      };
      const saved = await publishPlotMap(config, modelId);
      setPlots(saved.plots);
      // Fold the nudge into the width so the numbers on screen match what was published.
      setTransform((prev) => ({ ...prev, realWidthM: effectiveWidthM, scaleFactor: 1 }));
      setDirty(false);
      setSyncState('saved');
      setSyncMessage(`Published ${saved.plots.length} plot(s) - the client link shows them`);
      showToast.success('Plot map published', 'Clients see the same sheet, colours and prices.');
    } catch (error) {
      console.error('Plot map publish failed:', error);
      setSyncState('error');
      setSyncMessage(error instanceof Error ? error.message : 'Could not publish');
      showToast.error('Could not publish the plot map', error instanceof Error ? error.message : undefined);
    }
  };

  const size = drawing ? sitePlanSize(drawing.width, drawing.height, transform) : null;
  const mm = drawing ? mmPerPixel(drawing.width, transform) : 0;
  const selected = plots.find((plot) => plot.id === selectedId) ?? null;
  const totalValue = plots.reduce((sum, plot) => sum + (plot.price || 0), 0);
  const totalArea = plots.reduce((sum, plot) => sum + plot.areaSqm, 0);
  const availableCount = plots.filter((plot) => plot.status === 'available').length;
  const configForArea = drawing
    ? { realWidthM: transform.realWidthM, imageWidthPx: drawing.width, imageHeightPx: drawing.height }
    : null;

  return (
    <div
      ref={panelRef}
      style={panelStyle}
      className="nz-toolcard fixed right-4 z-50 w-96 max-w-[92vw] max-h-[85vh] flex flex-col pointer-events-auto overflow-hidden"
    >
      <div className="nz-toolcard-head shrink-0">
        <span className="nz-toolcard-title">
          <span className="nz-toolcard-dot" /> {isAdmin ? 'Site plan' : 'Plots'}
          <span className="nz-toolcard-hint">{isAdmin ? 'true scale + plots' : 'tap a plot for details'}</span>
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 w-7 p-0 text-slate-400 hover:text-white"
          onClick={onClose}
          aria-label="Close site plan"
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <div className="flex shrink-0 gap-1 border-b border-slate-700 bg-slate-800/60 px-2 py-1.5">
        {(isAdmin ? (['drawing', 'plots'] as const) : (['plots'] as const)).map((key) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`rounded-md px-2.5 py-1 text-[11px] font-medium capitalize transition-colors ${
              tab === key ? 'bg-cyan-500 text-slate-950' : 'text-slate-300 hover:bg-slate-700/60'
            }`}
          >
            {key === 'drawing' ? 'Drawing' : `Plots${plots.length ? ` (${plots.length})` : ''}`}
          </button>
        ))}
        {dirty && <span className="ml-auto self-center pr-1 text-[10px] text-amber-300">Unsaved</span>}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-slate-200">
        <input
          ref={inputRef}
          type="file"
          accept="image/*,application/pdf"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            void loadDrawing(file);
          }}
        />

        {!drawing && (
          <>
            <p className="text-xs text-slate-400">
              A plot layout, survey sheet or site plan, laid on the ground in metres. Enter one known dimension and the
              whole drawing scales with it, so plot sizes and setbacks match the model.
            </p>
            <Button
              className="w-full bg-linear-to-r from-cyan-500 to-blue-500 hover:from-cyan-400 hover:to-blue-400"
              disabled={busy}
              onClick={() => inputRef.current?.click()}
            >
              {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
              {busy ? 'Reading drawing...' : 'Upload layout (image or PDF)'}
            </Button>
          </>
        )}

        {drawing && tab === 'drawing' && (
          <>
            <div className="flex items-center gap-3 rounded-lg border border-slate-700 bg-slate-800/60 p-2">
              <img
                src={drawing.url}
                alt="Site drawing preview"
                className="h-16 w-16 shrink-0 rounded border border-slate-700 bg-white object-cover"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-white" title={drawing.name}>
                  {drawing.name}
                </p>
                <p className="text-[11px] text-slate-400">
                  {drawing.width} x {drawing.height} px
                  {size ? ` - placed at ${size.width.toFixed(1)} m x ${size.depth.toFixed(1)} m` : ''}
                </p>
              </div>
              {isAdmin && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 shrink-0 text-xs"
                  onClick={() => inputRef.current?.click()}
                  disabled={busy}
                >
                  Replace
                </Button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block text-[11px] text-slate-400">
                  Drawing width (m)
                  <span className="text-slate-500"> - real distance across the image</span>
                </span>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  disabled={!isAdmin}
                  value={transform.realWidthM}
                  onChange={(e) => {
                    patch({ realWidthM: clamp(num(e.target.value, 0), 0.1, 10000) });
                    markDirty();
                  }}
                  className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1.5 text-sm text-white outline-hidden focus:border-cyan-400 disabled:opacity-60"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] text-slate-400">
                  Scale nudge: <span className="text-cyan-300">{Math.round(transform.scaleFactor * 100)}%</span>
                </span>
                <input
                  type="range"
                  min={25}
                  max={200}
                  step={1}
                  disabled={!isAdmin}
                  value={Math.round(transform.scaleFactor * 100)}
                  onChange={(e) => {
                    patch({ scaleFactor: num(e.target.value, 100) / 100 });
                    markDirty();
                  }}
                  className="w-full"
                />
              </label>
            </div>

            <p className="rounded-md bg-slate-800/60 px-2 py-1.5 font-technical text-[11px] text-cyan-200">
              1 px = {mm.toFixed(2)} mm on site
              {size ? ` - footprint ${(size.width * size.depth).toFixed(0)} m²` : ''}
            </p>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block text-[11px] text-slate-400">Move X (m)</span>
                <input
                  type="number"
                  step={0.5}
                  disabled={!isAdmin}
                  value={Number(transform.offsetX.toFixed(2))}
                  onChange={(e) => {
                    patch({ offsetX: num(e.target.value, 0) });
                    markDirty();
                  }}
                  className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1.5 text-sm text-white outline-hidden focus:border-cyan-400 disabled:opacity-60"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] text-slate-400">Move Z (m)</span>
                <input
                  type="number"
                  step={0.5}
                  disabled={!isAdmin}
                  value={Number(transform.offsetZ.toFixed(2))}
                  onChange={(e) => {
                    patch({ offsetZ: num(e.target.value, 0) });
                    markDirty();
                  }}
                  className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1.5 text-sm text-white outline-hidden focus:border-cyan-400 disabled:opacity-60"
                />
              </label>
            </div>

            <label className="block">
              <span className="mb-1 block text-[11px] text-slate-400">
                Rotation: <span className="text-cyan-300">{Math.round(transform.rotationDeg)}°</span>
              </span>
              <input
                type="range"
                min={0}
                max={360}
                step={1}
                disabled={!isAdmin}
                value={transform.rotationDeg}
                onChange={(e) => {
                  patch({ rotationDeg: num(e.target.value, 0) });
                  markDirty();
                }}
                className="w-full"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block text-[11px] text-slate-400">
                  Opacity: <span className="text-cyan-300">{Math.round(transform.opacity * 100)}%</span>
                </span>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={Math.round(transform.opacity * 100)}
                  onChange={(e) => patch({ opacity: num(e.target.value, 90) / 100 })}
                  className="w-full"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] text-slate-400">Above ground (cm)</span>
                <input
                  type="number"
                  min={0}
                  max={50}
                  step={1}
                  value={transform.liftCm}
                  onChange={(e) => patch({ liftCm: clamp(num(e.target.value, 2), 0, 50) })}
                  className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1.5 text-sm text-white outline-hidden focus:border-cyan-400"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <Button size="sm" variant="outline" onClick={centreUnderModel}>
                <Crosshair className="mr-1 h-3.5 w-3.5" /> Centre under model
              </Button>
              <Button size="sm" variant="outline" onClick={toggleShow}>
                {visible ? <EyeOff className="mr-1 h-3.5 w-3.5" /> : <Eye className="mr-1 h-3.5 w-3.5" />}
                {visible ? 'Hide drawing' : 'Show drawing'}
              </Button>
              <Button size="sm" variant="ghost" onClick={resetTransform}>
                <RotateCcw className="mr-1 h-3.5 w-3.5" /> Reset scale
              </Button>
              {isAdmin && (
                <Button size="sm" variant="ghost" className="text-red-400 hover:text-red-300" onClick={removeDrawing}>
                  <Trash2 className="mr-1 h-3.5 w-3.5" /> Remove
                </Button>
              )}
            </div>

            <p className="text-[11px] leading-relaxed text-slate-500">
              Set the width to the real distance across the whole image, then check one known line with the measure
              tape. The sheet is unlit and lies 2 cm above the ground so it never flickers against the floor.
            </p>
          </>
        )}

        {drawing && tab === 'plots' && (
          <>
            <div className="grid grid-cols-3 gap-2 rounded-lg border border-slate-700 bg-slate-800/60 p-2 text-center">
              <div>
                <p className="text-[10px] uppercase tracking-wide text-slate-500">Plots</p>
                <p className="text-sm font-semibold text-white">{plots.length}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase tracking-wide text-slate-500">Available</p>
                <p className="text-sm font-semibold text-emerald-300">{availableCount}</p>
              </div>
              <div>
                <p className="text-[10px] uppercase tracking-wide text-slate-500">Value</p>
                <p className="text-sm font-semibold text-cyan-300">
                  {totalValue > 0 ? formatPrice(totalValue) : 'On request'}
                </p>
              </div>
            </div>

            {!isAdmin && (
              <p className="text-xs text-slate-300">
                Tap any plot on the layout below - its size, price and whether it is still available will show here.
              </p>
            )}

            {/* The sheet itself - click to select a plot, or to drop corners while tracing. */}
            <div className="space-y-1">
              <div
                className={`relative select-none overflow-hidden rounded-md border bg-white ${
                  drawingMode ? 'cursor-crosshair border-cyan-400' : 'cursor-pointer border-slate-700'
                }`}
                onClick={handleSheetClick}
                role="img"
                aria-label="Site drawing - click a plot to see its details"
              >
                <img
                  src={previewUrl ?? drawing.url}
                  alt=""
                  className="block w-full select-none"
                  draggable={false}
                />
              </div>
              {drawingMode && (
                <p className="text-[11px] text-cyan-300">
                  Click each corner in order. {draft.length} point(s). Press "Finish plot" to close it.
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
              {(['available', 'reserved', 'sold'] as PlotStatus[]).map((status) => (
                <span key={status} className="flex items-center gap-1.5">
                  <span
                    className="inline-block h-2.5 w-2.5 rounded-sm"
                    style={{ background: PLOT_COLORS[status].line }}
                  />
                  {STATUS_TEXT[status]}
                </span>
              ))}
            </div>

            {isAdmin && (
              <div className="flex flex-wrap gap-2">
                {!drawingMode ? (
                  <>
                    <Button
                      size="sm"
                      className="bg-cyan-500 text-slate-950 hover:bg-cyan-400"
                      onClick={() => {
                        setDrawingMode(true);
                        setDraft([]);
                        setSelectedId(null);
                      }}
                    >
                      <PenLine className="mr-1 h-3.5 w-3.5" /> Draw plot
                    </Button>
                    <Button size="sm" variant="outline" onClick={recalcAreas} disabled={plots.length === 0}>
                      Recalculate areas
                    </Button>
                  </>
                ) : (
                  <>
                    <Button size="sm" className="bg-cyan-500 text-slate-950 hover:bg-cyan-400" onClick={finishPlot}>
                      <Check className="mr-1 h-3.5 w-3.5" /> Finish plot
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setDraft((prev) => prev.slice(0, -1))}
                      disabled={draft.length === 0}
                    >
                      <Undo2 className="mr-1 h-3.5 w-3.5" /> Undo point
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setDraft([]);
                        setDrawingMode(false);
                      }}
                    >
                      Cancel
                    </Button>
                  </>
                )}
              </div>
            )}

            {selected && (
              <div className="space-y-2 rounded-lg border border-slate-600 bg-slate-800/70 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white">
                    Plot {selected.number || '(no number)'} · {formatPlotArea(selected.areaSqm)}
                    {selected.areaSqm > 0 ? ` · ${formatPlotAreaAre(selected.areaSqm)}` : ''}
                  </span>
                  {isAdmin && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 w-6 p-0 text-red-400 hover:text-red-300"
                      onClick={() => deletePlot(selected.id)}
                      aria-label={`Delete plot ${selected.number}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>

                {isAdmin ? (
                  <>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="mb-1 block text-[10px] uppercase tracking-wide text-slate-500">Plot number</span>
                        <input
                          value={selected.number}
                          onChange={(e) => updatePlot(selected.id, { number: e.target.value })}
                          className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-sm text-white outline-hidden focus:border-cyan-400"
                        />
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[10px] uppercase tracking-wide text-slate-500">Price (₹)</span>
                        <input
                          type="number"
                          min={0}
                          step={50000}
                          value={selected.price || ''}
                          placeholder="On request"
                          onChange={(e) => updatePlot(selected.id, { price: Math.max(0, num(e.target.value, 0)) })}
                          className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-sm text-white outline-hidden focus:border-cyan-400"
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="mb-1 block text-[10px] uppercase tracking-wide text-slate-500">Status</span>
                      <select
                        value={selected.status}
                        onChange={(e) => updatePlot(selected.id, { status: e.target.value as PlotStatus })}
                        className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-sm text-white outline-hidden focus:border-cyan-400"
                      >
                        {(['available', 'reserved', 'sold'] as PlotStatus[]).map((status) => (
                          <option key={status} value={status}>
                            {PLOT_STATUS_LABEL[status]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] uppercase tracking-wide text-slate-500">Area (m²)</span>
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={selected.areaSqm}
                        onChange={(e) =>
                          updatePlot(selected.id, { areaSqm: Math.max(0, num(e.target.value, selected.areaSqm)) })
                        }
                        className="w-full rounded-md border border-slate-600 bg-slate-900/70 px-2 py-1 text-sm text-white outline-hidden focus:border-cyan-400"
                      />
                    </label>
                  </>
                ) : (
                  // Buyer-facing card: no drawing jargon, just the three questions a
                  // client actually asks - how big, how much, is it still free.
                  <div className="space-y-1.5 text-xs text-slate-300">
                    <p className="text-lg font-semibold text-white">{formatPrice(selected.price)}</p>
                    {selected.price > 0 && (
                      <p className="text-[11px] text-slate-400">{formatPriceFull(selected.price)}</p>
                    )}
                    <p className="flex items-center gap-1.5">
                      <span
                        className="inline-block h-2 w-2 rounded-full"
                        style={{ background: PLOT_COLORS[selected.status].line }}
                      />
                      {STATUS_TEXT[selected.status]}
                    </p>
                    <p>
                      Plot size: <strong className="text-white">{formatPlotArea(selected.areaSqm)}</strong>
                    </p>
                    {selected.note && <p className="text-slate-400">{selected.note}</p>}
                    <a
                      className="mt-1 inline-flex items-center gap-1.5 rounded-md bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-cyan-400"
                      href={plotEnquiryHref(selected)}
                    >
                      <Mail className="h-3.5 w-3.5" /> Ask about this plot
                    </a>
                  </div>
                )}
              </div>
            )}

            {!selected && plots.length > 0 && (
              <p className="text-[11px] text-slate-400">Click a plot on the sheet to see its number, area and price.</p>
            )}

            {plots.length === 0 && (
              <p className="rounded-md border border-slate-700 bg-slate-800/50 px-3 py-3 text-xs text-slate-400">
                {isAdmin
                  ? 'No plots yet. Press "Draw plot", then click each corner of a plot on the sheet.'
                  : 'No plots published for this site yet.'}
              </p>
            )}

            {isAdmin && (
              <Button
                className="w-full bg-linear-to-r from-emerald-500 to-cyan-500 hover:from-emerald-400 hover:to-cyan-400"
                onClick={() => void savePlotMap()}
                disabled={syncState === 'saving' || !dirty}
              >
                {syncState === 'saving' ? (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                ) : (
                  <Save className="mr-2 h-4 w-4" />
                )}
                {syncState === 'saving' ? 'Publishing...' : dirty ? 'Publish plot map' : 'Published'}
              </Button>
            )}

            {syncMessage && (
              <p className={`text-[11px] ${syncState === 'error' ? 'text-red-300' : 'text-slate-400'}`}>
                {syncMessage}
              </p>
            )}

            <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-slate-500">
              <SquareStack className="mt-0.5 h-3 w-3 shrink-0" />
              Areas follow the drawing width, in m² and are. Colours: green available, amber reserved, red sold - the
              same on the client link.
            </p>
            {configForArea && plots.length > 0 && (
              <p className="text-[11px] text-slate-500">
                Total plotted area: {formatPlotArea(totalArea)}
                {totalArea > 0 ? ` · ${formatPlotAreaAre(totalArea)}` : ''}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
