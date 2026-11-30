import { projectId, supabase } from '../../supabase/client';
import type { PanoramaView, PanoramaViewMeta } from '../utils/panorama';

/**
 * 360° viewpoints for a model.
 *
 * Each viewpoint is stored under its own key, so opening the tour only downloads the view
 * the client is actually looking at, and publishing a new viewpoint never re-uploads the
 * whole tour.
 *
 *   GET    /public/panoramas?model=        - list (no face images)
 *   GET    /public/panorama?model=&id=     - one viewpoint with its six faces
 *   PUT    /api/admin/panorama             - publish/update one viewpoint
 *   DELETE /api/admin/panorama?model=&id=  - remove one
 */

const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Sign in as an admin to publish the tour');
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
}

export async function listPanoramas(modelId: string, signal?: AbortSignal): Promise<PanoramaViewMeta[]> {
  const response = await fetch(
    `${functionsBaseUrl}/public/panoramas?model=${encodeURIComponent(modelId)}`,
    { headers: { Accept: 'application/json' }, signal },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  return Array.isArray(json?.views) ? (json.views as PanoramaViewMeta[]) : [];
}

export async function fetchPanorama(modelId: string, id: string, signal?: AbortSignal): Promise<PanoramaView | null> {
  const response = await fetch(
    `${functionsBaseUrl}/public/panorama?model=${encodeURIComponent(modelId)}&id=${encodeURIComponent(id)}`,
    { headers: { Accept: 'application/json' }, signal },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  const view = json?.view as PanoramaView | undefined;
  return view && Array.isArray(view.faces) && view.faces.length === 6 ? view : null;
}

export async function publishPanorama(modelId: string, view: PanoramaView): Promise<void> {
  const headers = await authHeaders();
  const response = await fetch(`${functionsBaseUrl}/api/admin/panorama`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ modelId, view }),
  });
  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json();
      detail = typeof body?.error === 'string' ? body.error : '';
    } catch {
      // not JSON - the status is enough
    }
    throw new Error(detail || `Save failed (${response.status})`);
  }
}

export async function deletePanorama(modelId: string, id: string): Promise<void> {
  const headers = await authHeaders();
  const response = await fetch(
    `${functionsBaseUrl}/api/admin/panorama?model=${encodeURIComponent(modelId)}&id=${encodeURIComponent(id)}`,
    { method: 'DELETE', headers },
  );
  if (!response.ok) throw new Error(`Delete failed (${response.status})`);
}
