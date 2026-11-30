import { projectId, supabase } from '../../supabase/client';
import type { UnitsConfig } from './unitsConfig';

/**
 * Supabase access for the unit inventory.
 *
 * The browser never touches the kv table directly (it is service-role only), so both
 * calls go through the same edge function every other feature uses:
 *   GET  /public/units?model=<id>     - published inventory, no login (workspace + /demo)
 *   PUT  /api/admin/units             - admin publish, Bearer token checked server-side
 *
 * Inventories are per model. A model with none of its own falls back server-side to the
 * shared list that existed before inventories were per model, so nothing that was already
 * published disappears.
 *
 * Every failure is thrown so the caller can fall back to its cached copy: an offline
 * viewer or a not-yet-deployed function must never blank the workspace.
 */

const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

export type UnitsScope = 'model' | 'shared' | 'none';

export interface UnitsFetchResult {
  config: UnitsConfig | null;
  scope: UnitsScope;
}

function looksLikeConfig(value: unknown): value is UnitsConfig {
  const candidate = value as UnitsConfig | null;
  return !!candidate && Array.isArray(candidate.floors) && Array.isArray(candidate.units);
}

export async function fetchPublishedUnits(
  modelId?: string | null,
  signal?: AbortSignal,
): Promise<UnitsFetchResult> {
  const query = modelId ? `?model=${encodeURIComponent(modelId)}` : '';
  const response = await fetch(`${functionsBaseUrl}/public/units${query}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  const config = json?.config;
  const scope: UnitsScope = json?.scope === 'model' || json?.scope === 'shared' ? json.scope : 'none';
  // `null` means "nothing published yet" - different from a failure, so it is not an error.
  if (!config) return { config: null, scope: 'none' };
  if (!looksLikeConfig(config)) return { config: null, scope: 'none' };
  return { config, scope };
}

export async function publishUnits(config: UnitsConfig, modelId?: string | null): Promise<UnitsConfig> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Sign in as an admin to publish units');

  const response = await fetch(`${functionsBaseUrl}/api/admin/units`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ modelId: modelId || undefined, config }),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json();
      detail = typeof body?.error === 'string' ? body.error : '';
    } catch {
      // body was not JSON - the status code is enough
    }
    throw new Error(detail || `Publish failed (${response.status})`);
  }

  const json = await response.json();
  return looksLikeConfig(json?.config) ? json.config : config;
}
