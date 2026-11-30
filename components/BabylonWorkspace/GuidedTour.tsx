import React from 'react';
import { ArrowRight, X } from 'lucide-react';

/**
 * Three-step first-run tour of the workspace.
 *
 * The workspace has a lot in it, which is exactly why a first-time visitor needs a short,
 * concrete path through it: look around -> pick a unit -> walk and measure it. It is not a
 * feature tour of every panel (there are 100+); it only points at the three things a buyer
 * has to find in the first fifteen seconds.
 *
 * Shown once per browser (see TOUR_SEEN_KEY), then only on demand from the dock's Guide
 * button. Each step spotlights a real element with a dimming mask, so the explanation lines
 * up with the UI instead of floating over it.
 */

export const TOUR_SEEN_KEY = 'naviz.tour.workspace.v1';

interface Step {
  /** CSS selector for the element to spotlight, or null for the whole stage. */
  selector: string | null;
  title: string;
  body: string;
}

const STEPS: Step[] = [
  {
    selector: '.babylon-canvas',
    title: 'Look around',
    body: 'Drag to turn, scroll or pinch to zoom. This is the building in real time, not a video.',
  },
  {
    selector: '.nz-units-toggle',
    title: 'Pick your unit',
    body: 'Open this for every available unit: floor, area and price in ₹. You can only see what the admin has released.',
  },
  {
    selector: '.nz-dock',
    title: 'Walk it, then measure it',
    body: 'Fit frames the whole model, Set home saves your view, Flip turns around. Measure (T) reads real distances on the plan.',
  },
];

const CARD_W = 300;
const CARD_EST_H = 168;
const GAP = 14;

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
  bottom: number;
  right: number;
}

const sameRect = (a: Rect | null, b: Rect | null): boolean => {
  if (!a || !b) return a === b;
  return Math.abs(a.top - b.top) < 1 && Math.abs(a.left - b.left) < 1
    && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
};

export function GuidedTour({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [index, setIndex] = React.useState(0);
  const [rect, setRect] = React.useState<Rect | null>(null);
  const [viewport, setViewport] = React.useState({ w: 0, h: 0 });

  const step = STEPS[index];
  const isLast = index === STEPS.length - 1;

  const finish = React.useCallback(() => {
    try { window.localStorage.setItem(TOUR_SEEN_KEY, '1'); } catch { /* ignore */ }
    onClose();
  }, [onClose]);

  const next = React.useCallback(() => {
    setIndex((i) => (i >= STEPS.length - 1 ? i : i + 1));
  }, []);

  const back = React.useCallback(() => {
    setIndex((i) => (i <= 0 ? 0 : i - 1));
  }, []);

  // Restart from step 1 each time the tour is opened.
  React.useEffect(() => {
    if (open) setIndex(0);
  }, [open]);

  // Track the target element every frame - the panel animates open and the camera dock
  // shifts at breakpoints, so a one-off measurement would drift off the button. The current
  // step is read through a ref: a loop that only re-ran on [open] would otherwise keep
  // measuring step 1's target forever.
  const stepRef = React.useRef(step);
  stepRef.current = step;

  // Measure the new target as soon as the step changes, so the highlight is right even on
  // the first frame (requestAnimationFrame is throttled while the tab is not being drawn).
  React.useEffect(() => {
    const el = step.selector ? document.querySelector(step.selector) : null;
    const r = el ? el.getBoundingClientRect() : null;
    setRect(r
      ? { top: r.top, left: r.left, width: r.width, height: r.height, bottom: r.bottom, right: r.right }
      : null);
  }, [index, step.selector, open]);

  React.useEffect(() => {
    if (!open) return;
    let raf = 0;
    const measure = () => {
      const selector = stepRef.current.selector;
      const el = selector ? document.querySelector(selector) : null;
      const r = el ? el.getBoundingClientRect() : null;
      const nextRect: Rect | null = r
        ? { top: r.top, left: r.left, width: r.width, height: r.height, bottom: r.bottom, right: r.right }
        : null;
      setRect((prev) => (sameRect(prev, nextRect) ? prev : nextRect));
      setViewport((prev) => {
        const w = window.innerWidth;
        const h = window.innerHeight;
        return prev.w === w && prev.h === h ? prev : { w, h };
      });
      raf = requestAnimationFrame(measure);
    };
    measure();
    return () => cancelAnimationFrame(raf);
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(); }
      else if (e.key === 'Enter' || e.key === 'ArrowRight') { e.preventDefault(); isLast ? finish() : next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); back(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, isLast, finish, next, back]);

  if (!open) return null;

  // A target covering most of the screen (the whole stage on step 1) gets no mask: dimming
  // the model would hide the very thing the step asks you to look at.
  const bigTarget = !!rect && viewport.w > 0
    && rect.width > viewport.w * 0.7 && rect.height > viewport.h * 0.6;

  // Full-bleed on phones; anchored to the target on anything wider.
  const narrow = viewport.w > 0 && viewport.w <= 640;
  let cardStyle: React.CSSProperties = {};
  if (!narrow && rect && viewport.w > 0) {
    // Step 1 has no mask, so park the card out of the way at the top instead of under a
    // full-screen target.
    const below = !bigTarget && rect.bottom + GAP + CARD_EST_H < viewport.h - 12;
    const top = below ? rect.bottom + GAP : Math.max(12, rect.top - GAP - CARD_EST_H);
    const left = Math.min(
      Math.max(12, rect.left + rect.width / 2 - CARD_W / 2),
      Math.max(12, viewport.w - CARD_W - 12),
    );
    cardStyle = { top, left, width: CARD_W };
  }

  return (
    <div className="nz-tour" role="dialog" aria-label="Workspace tour" aria-live="polite">
      {/* Dim everything except the current target. */}
      {bigTarget ? null : rect ? (
        <div
          className="nz-tour__spot"
          style={{ top: rect.top - 6, left: rect.left - 6, width: rect.width + 12, height: rect.height + 12 }}
          aria-hidden
        />
      ) : (
        <div className="nz-tour__veil" aria-hidden />
      )}

      <div className="nz-tour__card" style={cardStyle}>
        <button type="button" className="nz-tour__x" onClick={finish} aria-label="Close the tour">
          <X className="w-4 h-4" />
        </button>

        <span className="nz-tour__count">Step {index + 1} of {STEPS.length}</span>
        <h3 className="nz-tour__title">{step.title}</h3>
        <p className="nz-tour__body">{step.body}</p>

        <div className="nz-tour__foot">
          <div className="nz-tour__dots" aria-hidden>
            {STEPS.map((s, i) => (
              <span key={s.title} className={`nz-tour__dot ${i === index ? 'is-on' : ''}`} />
            ))}
          </div>
          <div className="nz-tour__actions">
            {index > 0 && (
              <button type="button" className="nz-tour__btn" onClick={back}>Back</button>
            )}
            <button type="button" className="nz-tour__btn nz-tour__btn--primary" onClick={isLast ? finish : next}>
              {isLast ? 'Start exploring' : 'Next'}
              {!isLast && <ArrowRight className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** True when this browser has never finished/skipped the tour. */
export function shouldAutoStartTour(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(TOUR_SEEN_KEY) !== '1';
  } catch {
    return false;
  }
}
