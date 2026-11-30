import { projectId, supabase } from '../../supabase/client';
import { sanitisePlotMap, type PlotMapConfig } from '../utils/plotMap';

/**
 * A model's plot map, stored server-side so the client link shows the same sheet,
 * polygons and prices the studio published - without the admin having to keep the
 * browser tab open.
 *
 *   GET  /public/plotmap?model=<id>   - published map, no login
 *   PUT  /api/admin/plotmap           - publish, Bearer token checked server-side
 *
 * Every failure throws so the caller can fall back to its cached copy.
 */

const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

export async function fetchPublishedPlotMap(
  modelId: string,
  signal?: AbortSignal,
): Promise<PlotMapConfig | null> {
  const response = await fetch(`${functionsBaseUrl}/public/plotmap?model=${encodeURIComponent(modelId)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  return json?.config ? sanitisePlotMap(json.config) : null;
}

export async function publishPlotMap(config: PlotMapConfig, modelId: string): Promise<PlotMapConfig> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Sign in as an admin to publish the plot map');

  const response = await fetch(`${functionsBaseUrl}/api/admin/plotmap`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ modelId, config }),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json();
      detail = typeof body?.error === 'string' ? body.error : '';
    } catch {
      // not JSON - the status is enough
    }
    throw new Error(detail || `Publish failed (${response.status})`);
  }

  const json = await response.json();
  return json?.config ? sanitisePlotMap(json.config) ?? config : config;
}
