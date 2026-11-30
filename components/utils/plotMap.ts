/**
 * Plot map: the plots on a layout drawing, in drawing-normalised coordinates (0..1), so
 * the same data paints correctly over a small panel preview and the full-size ground
 * texture in 3D.
 *
 * Areas are computed from the drawing's real width and its pixel aspect ratio, which is
 * the same calibration the site-plan tool uses - so a plot reads its true size (m² and
 * are, the unit Indian layout sheets use) without re-entering anything.
 */

export interface PlotPoint {
  /** 0..1 across the drawing's width. */
  x: number;
  /** 0..1 down the drawing's height. */
  y: number;
}

export type PlotStatus = 'available' | 'reserved' | 'sold';

export interface Plot {
  id: string;
  /** Site / plot number exactly as printed on the sheet. */
  number: string;
  points: PlotPoint[];
  /** m². Recomputed from the polygon when the drawing is re-calibrated, editable after. */
  areaSqm: number;
  /** ₹, 0 = "on request". */
  price: number;
  status: PlotStatus;
  note?: string;
}

export interface PlotMapTransform {
  offsetX: number;
  offsetZ: number;
  rotationDeg: number;
}

export interface PlotMapConfig {
  version: 1;
  realWidthM: number;
  imageWidthPx: number;
  imageHeightPx: number;
  /** Downscaled copy of the drawing, stored server-side so clients see the same sheet. */
  image: string;
  plots: Plot[];
  /** Where the admin placed the sheet in 3D, reused by every viewer. */
  transform: PlotMapTransform;
  updatedAt?: string;
  modelId?: string;
}

export const PLOT_STATUS_LABEL: Record<PlotStatus, string> = {
  available: 'Available',
  reserved: 'Reserved',
  sold: 'Sold',
};

/** Fills/lines are translucent so the sheet's own linework and numbers stay readable. */
export const PLOT_COLORS: Record<PlotStatus, { fill: string; line: string; text: string }> = {
  available: { fill: 'rgba(34, 197, 94, 0.32)', line: 'rgba(21, 128, 61, 0.95)', text: '#052e16' },
  reserved: { fill: 'rgba(245, 158, 11, 0.34)', line: 'rgba(180, 83, 9, 0.95)', text: '#3b1d02' },
  sold: { fill: 'rgba(239, 68, 68, 0.30)', line: 'rgba(153, 27, 27, 0.95)', text: '#450a0a' },
};

export const newPlotId = () => `plot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** True real-world height of the drawing, metres. */
export function drawingHeightM(config: Pick<PlotMapConfig, 'realWidthM' | 'imageWidthPx' | 'imageHeightPx'>): number {
  if (config.imageWidthPx <= 0) return 0;
  return config.realWidthM * (config.imageHeightPx / config.imageWidthPx);
}

/** Shoelace area of a normalised polygon, in m². */
export function polygonAreaSqm(
  points: PlotPoint[],
  config: Pick<PlotMapConfig, 'realWidthM' | 'imageWidthPx' | 'imageHeightPx'>,
): number {
  if (points.length < 3) return 0;
  const widthM = config.realWidthM;
  const heightM = drawingHeightM(config);
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum / 2) * widthM * heightM;
}

export function pointInPolygon(point: PlotPoint, points: PlotPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[i];
    const b = points[j];
    if (a.y > point.y !== b.y > point.y && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y || 1e-9) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

const SQFT_PER_SQM = 10.7639;

/**
 * Square feet first, then m² - buyers read "1,200 sq ft" instantly, while the drawing and
 * the area figures on Indian layout sheets are metric. Both are always shown together so
 * a client can match either one.
 */
export function formatPlotArea(areaSqm: number): string {
  if (!isFiniteNumber(areaSqm) || areaSqm <= 0) return '-';
  const sqft = Math.round(areaSqm * SQFT_PER_SQM);
  return `${sqft.toLocaleString('en-IN')} sq ft · ${areaSqm.toFixed(1)} m²`;
}

/** The "are" figure the layout sheet itself is drawn in (1 are = 100 m²), for the admin. */
export function formatPlotAreaAre(areaSqm: number): string {
  if (!isFiniteNumber(areaSqm) || areaSqm <= 0) return '-';
  return `${(areaSqm / 100).toFixed(2)} are`;
}

export function formatPlotPrice(price: number): string {
  if (!isFiniteNumber(price) || price <= 0) return 'On request';
  return `₹${Math.round(price).toLocaleString('en-IN')}`;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not load the drawing'));
    image.src = url;
  });
}

export interface PaintOptions {
  /** Draw the plot numbers in the middle of each polygon. */
  labels?: boolean;
  /** A half-drawn polygon, drawn on top while the admin is tracing. */
  draft?: PlotPoint[];
  /** Currently selected plot, outlined heavier. */
  selectedId?: string | null;
  /** Cap the output size (the 3D texture never needs full camera resolution). */
  maxPx?: number;
}

/**
 * Drawing + the plot polygons baked into one image. Used for the panel preview and as the
 * plan texture in 3D, so what the admin traces is exactly what the client sees.
 */
export async function paintPlotOverlay(
  imageUrl: string,
  config: Pick<PlotMapConfig, 'realWidthM' | 'imageWidthPx' | 'imageHeightPx' | 'plots'>,
  options: PaintOptions = {},
): Promise<{ dataUrl: string; width: number; height: number }> {
  const image = await loadImage(imageUrl);
  const naturalWidth = image.naturalWidth || config.imageWidthPx;
  const naturalHeight = image.naturalHeight || config.imageHeightPx;
  const cap = options.maxPx ?? 2400;
  const scale = Math.min(1, cap / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(2, Math.round(naturalWidth * scale));
  const height = Math.max(2, Math.round(naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create a canvas for the plot map');
  ctx.drawImage(image, 0, 0, width, height);

  const labelSize = Math.max(9, Math.round(Math.min(width, height) * 0.018));

  for (const plot of config.plots) {
    if (plot.points.length < 3) continue;
    const colors = PLOT_COLORS[plot.status] ?? PLOT_COLORS.available;
    ctx.beginPath();
    plot.points.forEach((point, index) => {
      const px = point.x * width;
      const py = point.y * height;
      if (index === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fillStyle = colors.fill;
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, Math.min(width, height) * 0.0016);
    ctx.strokeStyle = colors.line;
    ctx.stroke();

    if (options.selectedId === plot.id) {
      ctx.lineWidth *= 2.4;
      ctx.strokeStyle = '#111827';
      ctx.stroke();
    }

    if (options.labels !== false && plot.number) {
      const cx = (plot.points.reduce((sum, p) => sum + p.x, 0) / plot.points.length) * width;
      const cy = (plot.points.reduce((sum, p) => sum + p.y, 0) / plot.points.length) * height;
      ctx.font = `600 ${labelSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = Math.max(2, labelSize * 0.22);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.strokeText(plot.number, cx, cy);
      ctx.fillStyle = colors.text;
      ctx.fillText(plot.number, cx, cy);
    }
  }

  if (options.draft && options.draft.length > 0) {
    ctx.beginPath();
    options.draft.forEach((point, index) => {
      const px = point.x * width;
      const py = point.y * height;
      if (index === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#0ea5e9';
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    for (const point of options.draft) {
      ctx.beginPath();
      ctx.arc(point.x * width, point.y * height, Math.max(3, width * 0.004), 0, Math.PI * 2);
      ctx.fillStyle = '#0ea5e9';
      ctx.fill();
    }
  }

  return { dataUrl: canvas.toDataURL('image/jpeg', 0.86), width, height };
}

/** Downscaled copy of the drawing for storage - keeps a published plot map small. */
export async function toStorableImage(imageUrl: string, maxPx = 1600): Promise<{ dataUrl: string; width: number; height: number }> {
  const image = await loadImage(imageUrl);
  const naturalWidth = image.naturalWidth;
  const naturalHeight = image.naturalHeight;
  const scale = Math.min(1, maxPx / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(2, Math.round(naturalWidth * scale));
  const height = Math.max(2, Math.round(naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not create a canvas for the drawing');
  // White underlay so a transparent PNG sheet still reads as paper.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(image, 0, 0, width, height);
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.78), width, height };
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Tolerant of partial/older payloads: a bad blob must never break the viewer. */
export function sanitisePlotMap(raw: unknown): PlotMapConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<PlotMapConfig>;
  if (!Array.isArray(candidate.plots)) return null;
  const imageWidthPx = isFiniteNumber(candidate.imageWidthPx) ? candidate.imageWidthPx : 0;
  const imageHeightPx = isFiniteNumber(candidate.imageHeightPx) ? candidate.imageHeightPx : 0;
  const realWidthM = isFiniteNumber(candidate.realWidthM) && candidate.realWidthM > 0 ? candidate.realWidthM : 0;
  if (!realWidthM || !imageWidthPx || !imageHeightPx) return null;

  const plots: Plot[] = candidate.plots
    .filter((plot): plot is Plot => !!plot && Array.isArray(plot.points) && plot.points.length >= 3)
    .slice(0, 500)
    .map((plot) => ({
      id: typeof plot.id === 'string' && plot.id ? plot.id : newPlotId(),
      number: typeof plot.number === 'string' ? plot.number : '',
      points: plot.points
        .filter((p) => p && isFiniteNumber(p.x) && isFiniteNumber(p.y))
        .map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) })),
      areaSqm: isFiniteNumber(plot.areaSqm) ? plot.areaSqm : 0,
      price: isFiniteNumber(plot.price) ? plot.price : 0,
      status: (plot.status === 'reserved' || plot.status === 'sold' ? plot.status : 'available') as PlotStatus,
      ...(typeof plot.note === 'string' && plot.note ? { note: plot.note } : {}),
    }))
    .filter((plot) => plot.points.length >= 3);

  const transform = candidate.transform;
  return {
    version: 1,
    realWidthM,
    imageWidthPx,
    imageHeightPx,
    image: typeof candidate.image === 'string' ? candidate.image : '',
    plots,
    transform: {
      offsetX: isFiniteNumber(transform?.offsetX) ? transform!.offsetX : 0,
      offsetZ: isFiniteNumber(transform?.offsetZ) ? transform!.offsetZ : 0,
      rotationDeg: isFiniteNumber(transform?.rotationDeg) ? transform!.rotationDeg : 0,
    },
    ...(typeof candidate.updatedAt === 'string' ? { updatedAt: candidate.updatedAt } : {}),
    ...(typeof candidate.modelId === 'string' ? { modelId: candidate.modelId } : {}),
  };
}
