import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Lock, ArrowRight } from 'lucide-react';
import { projectId } from '../supabase/client';
import { useApp, LAST_MODEL_ID_KEY } from '../contexts/AppContext';
import BabylonErrorBoundary from './BabylonErrorBoundary';

// Lazy for the same reason as everywhere else: the Babylon engine is ~1.25MB gzip.
const BabylonWorkspace = React.lazy(() => import('./BabylonWorkspace'));

const functionsBaseUrl = `https://${projectId}.supabase.co/functions/v1/make-server-cf230d31`;

type DemoState =
  | { status: 'loading' }
  | { status: 'locked'; name: string }
  | { status: 'error'; message: string }
  | { status: 'ready'; name: string };

const unlockedKey = (shareId: string) => `naviz.demo.model.${shareId}`;
const sceneKey = (modelId: string) => `naviz.demo.scene.${modelId}`;

/**
 * Public demo viewer at /demo/:shareId - no login.
 *
 * The admin can protect a link with a password. Then the server answers the plain GET with
 * `{ locked: true, name }` and nothing else, so no model data, thumbnail or file URL is
 * exposed until the correct password has been posted to /unlock. An unlocked model is kept
 * in sessionStorage for this tab only, so a refresh does not ask again but closing the tab
 * does.
 *
 * The workspace here runs with isAdmin={false}, so upload is impossible for a viewer, and
 * every upload/assign route on the server is admin-only anyway.
 */
export function DemoViewer() {
  const { shareId = '' } = useParams<{ shareId: string }>();
  const { setSelectedModel } = useApp();
  const [state, setState] = useState<DemoState>({ status: 'loading' });
  const [password, setPassword] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  // Hand a model to the workspace. Opening a demo must not replace a signed-in admin's own
  // "last opened model" (setSelectedModel remembers it for restore-on-refresh).
  const openModel = useCallback((model: any) => {
    const modelUrl = (model.ktx2Status === 'ready' && model.ktx2Url) || model.signedUrl;

    let previousLastModel: string | null = null;
    try { previousLastModel = localStorage.getItem(LAST_MODEL_ID_KEY); } catch { /* ignore */ }
    setSelectedModel({ ...model, modelUrl });
    try {
      if (previousLastModel === null) localStorage.removeItem(LAST_MODEL_ID_KEY);
      else localStorage.setItem(LAST_MODEL_ID_KEY, previousLastModel);
    } catch { /* ignore */ }

    // Scene edits travel with the demo payload (the viewer has no login to fetch them) -
    // stash them where sceneEditsPersistence looks when there is no session.
    if (model?.id) {
      try {
        if (model.scene) sessionStorage.setItem(sceneKey(String(model.id)), JSON.stringify(model.scene));
        else sessionStorage.removeItem(sceneKey(String(model.id)));
      } catch { /* ignore */ }
      try {
        sessionStorage.setItem(unlockedKey(shareId), JSON.stringify(model));
      } catch { /* ignore */ }
    }

    setState({ status: 'ready', name: model.name || 'Demo model' });
  }, [setSelectedModel, shareId]);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    setUnlockError(null);
    setPassword('');

    // Already unlocked in this tab: open straight away, then revalidate in the background.
    try {
      const cached = sessionStorage.getItem(unlockedKey(shareId));
      if (cached) {
        const model = JSON.parse(cached);
        if (model?.signedUrl || model?.ktx2Url) {
          openModel(model);
          return;
        }
      }
    } catch { /* ignore */ }

    (async () => {
      try {
        const res = await fetch(`${functionsBaseUrl}/public/demo/${encodeURIComponent(shareId)}`);
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.ok && data?.locked) {
          setState({ status: 'locked', name: data.name || 'Private model' });
          return;
        }
        if (!res.ok || !data?.model) {
          setState({
            status: 'error',
            message: res.status === 404
              ? 'This demo link is no longer active. Ask the person who shared it for a new link.'
              : 'The demo could not be loaded right now. Please try again in a moment.',
          });
          return;
        }
        openModel(data.model);
      } catch {
        if (!cancelled) setState({ status: 'error', message: 'The demo could not be loaded. Check your connection and try again.' });
      }
    })();
    return () => { cancelled = true; };
  }, [shareId, openModel]);

  const submitPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!password.trim() || unlocking) return;
    setUnlocking(true);
    setUnlockError(null);
    try {
      const res = await fetch(`${functionsBaseUrl}/public/demo/${encodeURIComponent(shareId)}/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.model) {
        openModel(data.model);
        return;
      }
      setUnlockError(
        res.status === 429
          ? (data?.error || 'Too many attempts. Please wait a few minutes.')
          : res.status === 401
            ? 'That password is not right. Please check with whoever sent you the link.'
            : (data?.error || 'Could not open the model. Please try again.'),
      );
    } catch {
      setUnlockError('Could not reach the server. Check your connection and try again.');
    } finally {
      setUnlocking(false);
    }
  };

  if (state.status !== 'ready') {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#1a1a1a] text-[#eceaea] p-6">
        <div className="w-full max-w-sm text-center space-y-4">
          <img src="/brand/navish-mark.svg" alt="Navish" className="w-14 mx-auto" />

          {state.status === 'loading' && (
            <>
              <div className="animate-spin w-8 h-8 border-2 border-[#ff4d4f] border-t-transparent rounded-full mx-auto" />
              <p className="text-sm text-[#c4c2c2]">Opening the model...</p>
            </>
          )}

          {state.status === 'locked' && (
            <form onSubmit={submitPassword} className="space-y-4 text-left">
              <div className="text-center space-y-1">
                <div className="mx-auto w-11 h-11 rounded-full bg-[#ff4d4f]/15 border border-[#ff4d4f]/35 flex items-center justify-center">
                  <Lock className="w-5 h-5 text-[#ff9d9e]" />
                </div>
                <p className="text-lg font-semibold pt-1">{state.name}</p>
                <p className="text-sm text-[#c4c2c2]">This model is private. Enter the password you were given to open it.</p>
              </div>

              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
                autoComplete="off"
                placeholder="Password"
                aria-label="Model password"
                className="w-full h-11 rounded-lg bg-[#232323] border border-[#3a3a3a] px-3 text-sm text-white placeholder-[#7a7a7a] outline-none focus:border-[#ff4d4f]/70"
              />

              {unlockError && (
                <p className="text-xs text-[#ff9d9e]" role="alert">{unlockError}</p>
              )}

              <button
                type="submit"
                disabled={unlocking || !password.trim()}
                className="w-full h-11 rounded-lg bg-[#ff4d4f] text-[#1a1a1a] text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {unlocking ? 'Checking...' : 'Open model'}
                {!unlocking && <ArrowRight className="w-4 h-4" />}
              </button>
            </form>
          )}

          {state.status === 'error' && (
            <>
              <p className="text-lg font-semibold">Demo unavailable</p>
              <p className="text-sm text-[#c4c2c2]">{state.message}</p>
              <Link to="/" className="inline-block mt-2 px-4 py-2 rounded bg-[#ff4d4f] text-[#1a1a1a] text-sm font-semibold">
                Go to Navish
              </Link>
            </>
          )}
        </div>
      </div>
    );
  }

  const demoBadge = (
    <div className="flex items-center gap-2 px-2">
      <img src="/brand/navish-mark.svg" alt="" className="w-6" aria-hidden />
      <span className="text-sm font-semibold text-white truncate max-w-[40vw]">{state.name}</span>
      <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-[#ff4d4f]/20 text-[#ff9d9e] border border-[#ff4d4f]/40">Demo</span>
    </div>
  );

  return (
    <div className="fixed inset-0 z-40 bg-[#111]">
      <BabylonErrorBoundary>
        <Suspense
          fallback={
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="animate-spin w-8 h-8 border-2 border-[#ff4d4f] border-t-transparent rounded-full" />
            </div>
          }
        >
          <BabylonWorkspace
            workspaceId={`demo-${shareId}`}
            isAdmin={false}
            enablePhysics={false}
            enableXR={true}
            enableSpatialAudio={false}
            topBarExtraLeft={demoBadge}
          />
        </Suspense>
      </BabylonErrorBoundary>
    </div>
  );
}
