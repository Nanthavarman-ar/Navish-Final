import React from 'react';
import { SAMPLE_FLOORS, SAMPLE_UNITS, type FloorConfig, type FloorView, type UnitInfo } from './unitsData';
import { fetchPublishedUnits, publishUnits } from './unitsRemote';

/**
 * Admin-owned unit inventory, **per model**: Supabase is the source of truth, localStorage
 * is only a cache so the panel paints instantly and still works offline.
 *
 *   admin  -> edits publish to /api/admin/units with that model's id (debounced)
 *   client -> reads /public/units?model=<id>, read-only, falls back to the cached copy
 *
 * A model with no inventory of its own falls back server-side to the shared list, so any
 * project that was published before inventories were per model keeps showing it.
 *
 * An empty inventory is a valid published state (units not released yet), so "nothing
 * fetched" and "everything cleared" stay distinguishable: `null` means unknown, `[]` means
 * published-empty.
 */

export interface UnitsConfig {
  version: 1;
  floors: FloorConfig[];
  units: UnitInfo[];
  updatedAt?: string;
  modelId?: string;
}

export type UnitsSyncStatus = 'loading' | 'cloud' | 'local' | 'saving' | 'error';

export const UNITS_CONFIG_KEY = 'naviz.units.config.v1';

const cacheKeyFor = (modelId?: string | null): string =>
  modelId ? `${UNITS_CONFIG_KEY}:${modelId}` : UNITS_CONFIG_KEY;

export function defaultUnitsConfig(): UnitsConfig {
  return {
    version: 1,
    floors: SAMPLE_FLOORS.map((f) => ({ ...f })),
    units: SAMPLE_UNITS.map((u) => ({ ...u, focus: { ...u.focus } })),
  };
}

/** A site with no published inventory: the panel shows an empty state, not fake units. */
export function emptyUnitsConfig(): UnitsConfig {
  return { version: 1, floors: [], units: [] };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function finiteOrNull(value: unknown): number | null {
  return isFiniteNumber(value) ? value : null;
}

function vec3OrNull(value: unknown): { x: number; y: number; z: number } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { x?: unknown; y?: unknown; z?: unknown };
  const x = finiteOrNull(v.x);
  const y = finiteOrNull(v.y);
  const z = finiteOrNull(v.z);
  return x === null || y === null || z === null ? null : { x, y, z };
}

/** Tolerant read of a saved per-floor camera view; a partial one is dropped entirely. */
export function sanitiseFloorView(raw: unknown): FloorView | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const position = vec3OrNull(source.position);
  if (!position) return null;
  const view: FloorView = { position };
  const rotation = vec3OrNull(source.rotation);
  if (rotation) view.rotation = rotation;
  const target = vec3OrNull(source.target);
  if (target) view.target = target;
  const alpha = finiteOrNull(source.alpha);
  const beta = finiteOrNull(source.beta);
  const radius = finiteOrNull(source.radius);
  if (alpha !== null) view.alpha = alpha;
  if (beta !== null) view.beta = beta;
  if (radius !== null) view.radius = radius;
  return view;
}

/** Tolerant of older/partial payloads - never let a bad blob break the workspace. */
export function sanitiseUnitsConfig(raw: unknown): UnitsConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<UnitsConfig>;
  if (!Array.isArray(candidate.floors) || !Array.isArray(candidate.units)) return null;

  const floors: FloorConfig[] = candidate.floors
    .filter((f): f is FloorConfig => !!f && isFiniteNumber(f.level) && typeof f.name === 'string')
    .map((f) => {
      // Manual slice height and the saved per-floor camera view must survive a round trip
      // through the server and the cache - dropping them here reverted every "Use view"
      // back to "auto" the moment the debounced publish came back.
      const floor: FloorConfig = { level: f.level, name: f.name };
      const height = (f as { height?: unknown }).height;
      if (isFiniteNumber(height)) floor.height = height;
      const view = sanitiseFloorView((f as { view?: unknown }).view);
      if (view) floor.view = view;
      return floor;
    });

  const validLevels = new Set(floors.map((f) => f.level));
  const units: UnitInfo[] = candidate.units
    .filter((u): u is UnitInfo => !!u && typeof u.id === 'string' && typeof u.code === 'string')
    .map((u) => ({
      id: u.id,
      code: u.code,
      floor: isFiniteNumber(u.floor) ? u.floor : floors[0]?.level ?? 1,
      faces: typeof u.faces === 'string' ? u.faces : '',
      levels: isFiniteNumber(u.levels) ? u.levels : 1,
      area: isFiniteNumber(u.area) ? u.area : 0,
      price: isFiniteNumber(u.price) ? u.price : 0,
      bedrooms: isFiniteNumber(u.bedrooms) ? u.bedrooms : 0,
      status: (u.status === 'reserved' || u.status === 'sold' ? u.status : 'available') as UnitInfo['status'],
      focus: {
        x: isFiniteNumber(u.focus?.x) ? u.focus.x : 0,
        y: isFiniteNumber(u.focus?.y) ? u.focus.y : 0,
        z: isFiniteNumber(u.focus?.z) ? u.focus.z : 0.26,
        zoom: isFiniteNumber(u.focus?.zoom) ? u.focus.zoom : 0.9,
        alpha: isFiniteNumber(u.focus?.alpha) ? u.focus.alpha : undefined,
        beta: isFiniteNumber(u.focus?.beta) ? u.focus.beta : undefined,
      },
    }))
    // Drop units whose floor was deleted, so the panel never shows an orphan.
    .filter((u) => validLevels.size === 0 || validLevels.has(u.floor));

  return {
    version: 1,
    floors,
    units,
    ...(typeof candidate.updatedAt === 'string' ? { updatedAt: candidate.updatedAt } : {}),
    ...(typeof candidate.modelId === 'string' ? { modelId: candidate.modelId } : {}),
  };
}

// --- Local cache ----------------------------------------------------------

function readCache(modelId?: string | null): UnitsConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(cacheKeyFor(modelId));
    if (!raw) return null;
    return sanitiseUnitsConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeCache(config: UnitsConfig, modelId?: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(cacheKeyFor(modelId), JSON.stringify(config));
  } catch {
    // Storage full / disabled (private mode): in-memory state still works this session.
  }
}

/**
 * Cached copy for this model.
 *
 * A model we have never published anything for starts EMPTY, not with the sample
 * inventory: the sample is demo data for trying the editor out, and showing it as if it
 * were the project's real floors is exactly what made two different client models look
 * identical ("ellarukum onne thaa kaatuthu"). The sample is still available on demand from
 * the admin editor's "Load sample" button.
 */
export function loadUnitsConfig(modelId?: string | null): UnitsConfig {
  return readCache(modelId) ?? (modelId ? emptyUnitsConfig() : defaultUnitsConfig());
}

export function saveUnitsConfig(config: UnitsConfig, modelId?: string | null): void {
  writeCache(config, modelId);
}

// --- Hook -----------------------------------------------------------------

export interface UseUnitsConfigResult {
  config: UnitsConfig;
  setConfig: (next: UnitsConfig) => void;
  reset: () => void;
  /** Where the current data came from / whether the last publish succeeded. */
  status: UnitsSyncStatus;
  errorMessage: string | null;
  /** 'model' = this model's own inventory, 'shared' = the project-wide fallback. */
  scope: 'model' | 'shared' | 'none';
}

const PUBLISH_DEBOUNCE_MS = 700;

export function useUnitsConfig(
  options: { canPublish?: boolean; modelId?: string | null } = {},
): UseUnitsConfigResult {
  const { canPublish = false, modelId = null } = options;
  const [config, setConfigState] = React.useState<UnitsConfig>(() => loadUnitsConfig(modelId));
  const [status, setStatus] = React.useState<UnitsSyncStatus>('loading');
  const [scope, setScope] = React.useState<'model' | 'shared' | 'none'>('none');
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  // Once the admin starts editing, an in-flight fetch must not overwrite their work.
  const dirtyRef = React.useRef(false);
  const saveTimerRef = React.useRef<number | null>(null);
  const modelIdRef = React.useRef(modelId);
  modelIdRef.current = modelId;

  // Load this model's inventory; re-runs when a different model is opened.
  React.useEffect(() => {
    const controller = new AbortController();
    dirtyRef.current = false;
    setConfigState(loadUnitsConfig(modelId));
    setScope('none');
    setStatus('loading');

    fetchPublishedUnits(modelId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || dirtyRef.current) return;
        if (result.config) {
          setConfigState(result.config);
          writeCache(result.config, modelId);
          setScope(result.scope);
          setStatus('cloud');
        } else {
          // Nothing published for THIS model: start from an empty inventory rather than
          // whatever another model (or the old device cache) happened to show.
          const local = loadUnitsConfig(modelId);
          setConfigState(local.floors.length || local.units.length ? local : emptyUnitsConfig());
          setStatus('local');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('local');
      });
    return () => controller.abort();
  }, [modelId]);

  const publish = React.useCallback(async (next: UnitsConfig) => {
    try {
      setStatus('saving');
      const stored = await publishUnits(next, modelIdRef.current);
      setConfigState(stored);
      writeCache(stored, modelIdRef.current);
      setScope(modelIdRef.current ? 'model' : 'shared');
      setStatus('cloud');
      setErrorMessage(null);
    } catch (error) {
      setStatus('error');
      setErrorMessage(error instanceof Error ? error.message : 'Could not publish units');
    }
  }, []);

  const setConfig = React.useCallback((next: UnitsConfig) => {
    dirtyRef.current = true;
    setConfigState(next);
    writeCache(next, modelIdRef.current);
    if (!canPublish) return;

    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void publish(next);
    }, PUBLISH_DEBOUNCE_MS);
  }, [canPublish, publish]);

  const reset = React.useCallback(() => {
    setConfig(defaultUnitsConfig());
  }, [setConfig]);

  // Flush a pending publish on unmount so a quick close doesn't drop the last edit.
  React.useEffect(() => () => {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
  }, []);

  // Keep other tabs / the public viewer window in sync with local edits.
  React.useEffect(() => {
    const key = cacheKeyFor(modelId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return;
      const next = readCache(modelId);
      if (next) setConfigState(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [modelId]);

  return { config, setConfig, reset, status, errorMessage, scope };
}

/** Floors in display order, regardless of how the admin entered them. */
export function sortedFloors(config: UnitsConfig): FloorConfig[] {
  return [...config.floors].sort((a, b) => a.level - b.level);
}

export function unitsOnFloor(config: UnitsConfig, level: number): UnitInfo[] {
  return config.units.filter((u) => u.floor === level);
}
