import React from 'react';
import { Footprints, MousePointer, LayoutGrid, MapPin, Headset } from 'lucide-react';

export type ViewMode = 'walk' | 'orbit' | 'dollhouse' | 'vr' | 'ar';

interface ViewModeSelectorProps {
  mode: ViewMode;
  onModeChange: (mode: ViewMode) => void;
  compact?: boolean;
  deviceSupport?: Partial<Record<ViewMode, ('browser' | 'tablet' | 'mobile' | 'headset')[]>>;
}

/**
 * Where you are in the model: three ways to look, then two ways to step into it.
 *
 * Was five identical icon buttons with no grouping, and the active one lit up red - which
 * read as a warning and matched nothing else in the glass shell. It is now one segmented
 * control: the three "look" modes, a hairline, then the two "enter" modes, with the active
 * segment carrying the workspace accent. Handlers are untouched.
 */
const MODES: { id: ViewMode; label: string; hint: string; icon: React.ElementType; enter?: boolean }[] = [
  { id: 'walk', label: 'Walk', hint: 'Walk through the model at eye level', icon: Footprints },
  { id: 'orbit', label: 'Orbit', hint: 'Click and drag around the model', icon: MousePointer },
  { id: 'dollhouse', label: 'Dollhouse', hint: "Tilted bird's-eye view of the whole floor", icon: LayoutGrid },
  { id: 'vr', label: 'VR', hint: 'View in VR headset', icon: Headset, enter: true },
  { id: 'ar', label: 'On site', hint: 'Place the model in your room (AR)', icon: MapPin, enter: true },
];

export function ViewModeSelector({ mode, onModeChange, compact }: ViewModeSelectorProps) {
  return (
    <div className={`nz-seg ${compact ? 'nz-seg--compact' : ''}`} role="group" aria-label="View mode">
      {MODES.map(({ id, label, hint, icon: Icon, enter }) => {
        const isActive = mode === id;
        return (
          <React.Fragment key={id}>
            {enter && <span className="nz-seg-div" aria-hidden />}
            <button
              type="button"
              onClick={() => onModeChange(id)}
              className={`nz-seg-item ${isActive ? 'is-on' : ''}`}
              title={`${label} - ${hint}`}
              aria-pressed={isActive}
              aria-label={`${label} - ${hint}`}
            >
              <Icon className="w-4 h-4" />
              <span className="nz-seg-label">{label}</span>
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );
}
