/** Time-window helpers for the time bar (TFRs and scheduled SUA). Complete (W0). */

export interface TimeWindow {
  /** ISO UTC */
  start?: string;
  /** ISO UTC; absent means open ended */
  end?: string;
}

/** True when `at` falls in [start, end). A window with no start is treated as already started. */
export function windowActiveAt(w: TimeWindow, at: Date): boolean {
  const t = at.getTime();
  if (w.start && Date.parse(w.start) > t) return false;
  if (w.end && Date.parse(w.end) <= t) return false;
  return true;
}

/**
 * Active when no windows are given (always on), or any window is active.
 * Never use the schedule feed's `status_id` as an activation flag (PLAN 3.3).
 */
export function anyWindowActiveAt(windows: TimeWindow[] | undefined, at: Date): boolean {
  if (!windows || windows.length === 0) return true;
  return windows.some((w) => windowActiveAt(w, at));
}
