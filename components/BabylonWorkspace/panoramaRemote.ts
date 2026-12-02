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

/** A publish that failed in a way a smaller payload could fix (the server said 413). */
export class PanoramaTooLargeError extends Error {
  constructor(message: string, readonly bytes: number) {
    super(message);
    this.name = 'PanoramaTooLargeError';
  }
}

export interface PublishPanoramaResult {
  /** Size of the publish request body in bytes, logged so a failure is never a guess. */
  bytes: number;
}

export async function publishPanorama(modelId: string, view: PanoramaView): Promise<PublishPanoramaResult> {
  const headers = await authHeaders();
  const payload = JSON.stringify({ modelId, view });
  const bytes = payload.length;
  const response = await fetch(`${functionsBaseUrl}/api/admin/panorama`, {
    method: 'PUT',
    headers,
    body: payload,
  });
  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json();
      detail = typeof body?.error === 'string' ? body.error : '';
    } catch {
      // not JSON - the status is enough
    }
    const message = `${detail || `Save failed (${response.status})`} [HTTP ${response.status}, ${Math.round(bytes / 1024)} KB]`;
    if (response.status === 413 || /too large|too big|payload/i.test(detail)) {
      throw new PanoramaTooLargeError(message, bytes);
    }
    throw new Error(message);
  }
  return { bytes };
}

/**
 * Confirms a viewpoint is actually readable back from the server. Publishing used to be
 * treated as done the moment the PUT returned, which is why a view that never landed could
 * still report success - this reads the same view the client link will read.
 */
export async function verifyPanoramaSaved(modelId: string, id: string): Promise<boolean> {
  const response = await fetch(
    `${functionsBaseUrl}/public/panorama?model=${encodeURIComponent(modelId)}&id=${encodeURIComponent(id)}`,
    { headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } },
  );
  if (!response.ok) return false;
  const json = await response.json().catch(() => null);
  const view = json?.view as PanoramaView | undefined;
  return Boolean(view && Array.isArray(view.faces) && view.faces.length === 6);
}

export async function deletePanorama(modelId: string, id: string): Promise<void> {
  const headers = await authHeaders();
  const response = await fetch(
    `${functionsBaseUrl}/api/admin/panorama?model=${encodeURIComponent(modelId)}&id=${encodeURIComponent(id)}`,
    { method: 'DELETE', headers },
  );
  if (!response.ok) throw new Error(`Delete failed (${response.status})`);
}
