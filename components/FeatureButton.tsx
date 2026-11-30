import React from 'react';
import { motion } from 'framer-motion';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip';
import { Loader2, Star, EyeOff } from 'lucide-react';

/**
 * A single tool in the Features drawer.
 *
 * Restyled as a "wired" switch tile: icon in a tinted square, name, and an explicit
 * ON/OFF state badge, so it is obvious at a glance which tools are live. All behaviour
 * (toggle, hide, tooltip, disabled/loading) is unchanged - only the presentation moved
 * from a stacked icon-button grid to a compact row tile.
 */

interface Feature {
  id: string;
  name: string;
  icon: React.ComponentType<{ className?: string }>;
  category: string;
  enabled?: boolean;
  hotkey?: string;
  description: string;
  performanceImpact?: number;
  dependencies?: string[];
  isEssential?: boolean;
}

interface FeatureButtonProps {
  feature: Feature;
  active: boolean;
  isLoading?: boolean;
  showPerformance?: boolean;
  onToggle: (featureId: string | number, enabled: boolean) => void;
  onHide?: () => void;
  forceShowHideControl?: boolean;
  size?: 'sm' | 'default' | 'lg';
  variant?: 'grid' | 'list' | 'compact';
}

const FeatureButton: React.FC<FeatureButtonProps> = ({
  feature,
  active,
  isLoading = false,
  showPerformance = false,
  onToggle,
  onHide,
  forceShowHideControl = false,
  variant = 'grid',
}) => {
  const impact = feature.performanceImpact ?? 0;
  const impactTone = impact <= 2 ? 'text-emerald-400' : impact <= 5 ? 'text-amber-400' : impact <= 8 ? 'text-orange-400' : 'text-red-400';
  const Icon = feature.icon;
  const isList = variant === 'list';

  const tile = (
    <div className={`nz-feat-wrap ${onHide ? 'has-hide' : ''}`}>
      <button
        type="button"
        onClick={() => onToggle(feature.id, !active)}
        disabled={isLoading}
        aria-pressed={active}
        aria-label={`${feature.name}: ${feature.description}`}
        className={`nz-feat ${active ? 'is-on' : ''} ${isList ? 'nz-feat--list' : ''}`}
      >
        <span className="nz-feat-icon">
          {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Icon className="w-4 h-4" />}
        </span>

        <span className="nz-feat-body">
          <span className="nz-feat-name">
            {feature.name}
            {feature.isEssential && <Star className="w-3 h-3 text-amber-400 shrink-0" />}
          </span>
          <span className="nz-feat-meta">
            <span className="nz-feat-state">{active ? 'On' : 'Off'}</span>
            {feature.hotkey && isList && <kbd className="nz-feat-key">{feature.hotkey}</kbd>}
            {showPerformance && impact > 0 && (
              <span className={`nz-feat-imp ${impactTone}`} title={`Performance impact ${impact}/10`}>
                {impact}/10
              </span>
            )}
          </span>
        </span>

        <span className="nz-feat-led" aria-hidden />
      </button>

      {onHide && !feature.isEssential && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onHide();
          }}
          className={`nz-feat-hide ${forceShowHideControl ? 'is-always' : ''}`}
          title={`Hide ${feature.name} from this list`}
          aria-label={`Hide ${feature.name} from this list`}
        >
          <EyeOff className="w-2.5 h-2.5" />
        </button>
      )}
    </div>
  );

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>{tile}</TooltipTrigger>
        <TooltipContent side="right" className="max-w-xs">
          <div>
            <div className="font-medium">{feature.name}</div>
            <div className="text-sm text-gray-300 mt-1">{feature.description}</div>
            <div className="text-xs text-gray-300 mt-2">
              {active ? 'On - click to turn this off.' : 'Off - click to turn this on.'}
              {feature.hotkey && (
                <>
                  {' '}Or press{' '}
                  <kbd className="px-1.5 py-0.5 mx-0.5 bg-gray-800 text-gray-100 rounded font-mono">{feature.hotkey}</kbd>{' '}
                  from the keyboard.
                </>
              )}
            </div>
            {impact > 0 && <div className="text-xs text-gray-300 mt-1">Performance impact: {impact}/10</div>}
            {feature.dependencies && feature.dependencies.length > 0 && (
              <div className="text-xs text-gray-300 mt-1">Needs: {feature.dependencies.join(', ')}</div>
            )}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

export default FeatureButton;
