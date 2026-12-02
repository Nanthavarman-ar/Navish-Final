import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { ArrowRight, ChevronUp, Layers, Scissors, X } from 'lucide-react';
import type { FloorConfig } from './unitsData';

interface FloorSelectorProps {
  /** Admin-defined floors. Empty means nothing is published - the card is not rendered. */
  floors: FloorConfig[];
  /** Level the camera is currently on, if any. */
  currentLevel: number | null;
  onEnter: (level: number) => void;
  /** Whether everything above the chosen level is hidden (roof-off / dollhouse). */
  cutaway: boolean;
  onCutawayChange: (cutaway: boolean) => void;
  /** How many units this floor has - shown per row so the picker is tied to the inventory. */
  unitCountFor?: (level: number) => number;
}

/**
 * "Choose your floor" - the reference site's level stepper.
 *
 * Rendered only when the admin has published at least one floor, and it is purely an
 * overlay: it never touches the scene itself. BabylonWorkspace turns `onEnter` into a
 * camera move (and optional cutaway), so an empty or single-floor project behaves exactly
 * as it did before this existed.
 */
const FloorSelector: React.FC<FloorSelectorProps> = ({
  floors,
  currentLevel,
  onEnter,
  cutaway,
  onCutawayChange,
  unitCountFor,
}) => {
  const sorted = React.useMemo(() => [...floors].sort((a, b) => a.level - b.level), [floors]);
  const [open, setOpen] = React.useState(false);
  const [pending, setPending] = React.useState<number | null>(null);

  // Keep the highlighted choice in sync when a level is entered from elsewhere.
  React.useEffect(() => {
    if (currentLevel !== null) setPending(currentLevel);
  }, [currentLevel]);

  if (sorted.length === 0) return null;

  const active = pending ?? currentLevel ?? sorted[0].level;
  const activeFloor = sorted.find((f) => f.level === active) ?? sorted[0];

  return (
    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-2 pointer-events-none">
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            className="nz-floor-card pointer-events-auto w-[min(320px,calc(100vw-24px))]"
            role="dialog"
            aria-label="Choose your floor"
          >
            <header className="flex items-center justify-between px-4 pt-3 pb-2">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-cyan-300" />
                <h2 className="text-sm font-semibold text-white">Choose your floor</h2>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-full p-1.5 text-white/60 hover:text-white hover:bg-white/10 transition-colors"
                aria-label="Close floor picker"
              >
                <X className="w-4 h-4" />
              </button>
            </header>

            <div className="max-h-[38vh] overflow-y-auto px-3 pb-2 space-y-1.5">
              {sorted.map((f) => {
                // The auto-generated "Level N" name just repeated the row's own title, which
                // made this list look like placeholder text with no link to the project. A
                // real name is shown as-is; otherwise the row shows how many units sit there,
                // which ties the floor picker to the inventory panel beside it.
                const customName = f.name && !/^level\s*\d+$/i.test(f.name.trim()) ? f.name : null;
                const count = unitCountFor ? unitCountFor(f.level) : 0;
                return (
                  <button
                    key={f.level}
                    type="button"
                    // A click enters the level outright. It used to only mark the row and
                    // wait for the separate "Enter level" button, so clicking a floor looked
                    // like it did nothing at all - which is exactly how it was reported.
                    onClick={() => { setPending(f.level); onEnter(f.level); }}
                    aria-pressed={active === f.level}
                    className={`nz-floor-row w-full rounded-xl px-3 py-2 text-left transition-colors ${
                      active === f.level ? 'is-active' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-white">Level {f.level}</span>
                      <span className="nz-floor-row-meta">
                        {customName ?? `${count} unit${count === 1 ? '' : 's'}`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="px-3 pb-3">
              <button
                type="button"
                onClick={() => onEnter(activeFloor.level)}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-cyan-400/90 px-3 py-2 text-xs font-semibold text-slate-900 hover:bg-cyan-300 transition-colors"
              >
                Enter level {activeFloor.level}
                <ArrowRight className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                onClick={() => onCutawayChange(!cutaway)}
                aria-pressed={cutaway}
                className={`mt-2 flex w-full items-center justify-between rounded-xl px-3 py-2 text-[11px] transition-colors ${
                  cutaway ? 'text-cyan-200 bg-cyan-400/10' : 'text-white/60 hover:text-white/85'
                }`}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Scissors className="w-3.5 h-3.5" />
                  Cut away everything above this level
                </span>
                <span className={`h-4 w-7 rounded-full p-0.5 transition-colors ${cutaway ? 'bg-cyan-400/70' : 'bg-white/15'}`}>
                  <span className={`block h-3 w-3 rounded-full bg-white transition-transform ${cutaway ? 'translate-x-3' : ''}`} />
                </span>
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="nz-floor-toggle pointer-events-auto flex items-center gap-2 rounded-full px-3.5 py-2 text-xs font-medium text-white/90 hover:text-white transition-colors"
        aria-label={open ? 'Hide floor picker' : 'Choose your floor'}
        aria-expanded={open}
      >
        <Layers className="w-4 h-4" />
        {currentLevel !== null ? `Level ${currentLevel}` : 'Choose your floor'}
        <ChevronUp className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
    </div>
  );
};

export default FloorSelector;
