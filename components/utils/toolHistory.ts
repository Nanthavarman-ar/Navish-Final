/**
 * Generic undo/redo hook for tools whose edits aren't a mesh transform or material the
 * workspace can diff itself: an AR placement scale, a floor/unit layout, a panel's own
 * state. The tool calls this with the two functions that put the world back into the
 * state before and after its change; BabylonWorkspace pushes it onto the SAME undo stack
 * the gizmo / Material Editor / annotation edits already use, so Ctrl+Z, Ctrl+Shift+Z and
 * Reset cover every tool instead of only the ones with a built-in entry kind.
 *
 * Kept as a window event (like the existing naviz:transformSnapshot bridge) so panels
 * several levels deep can register a change without threading a callback through every
 * intermediate component.
 */

export interface ToolHistoryAction {
  /** Shown in toasts/undo bookkeeping, e.g. "Model scale (AR)". */
  label: string;
  undo: () => void | Promise<void>;
  redo: () => void | Promise<void>;
}

export const TOOL_HISTORY_EVENT = 'naviz:toolHistory';

export function pushToolHistoryAction(action: ToolHistoryAction): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ToolHistoryAction>(TOOL_HISTORY_EVENT, { detail: action }));
}
