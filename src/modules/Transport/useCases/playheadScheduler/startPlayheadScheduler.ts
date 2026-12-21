import { disposePlayheadScheduler } from './disposePlayheadScheduler';
import { type PreparedInitialBrowserPlayback } from './prepareInitialBrowserPlayback';
import { startSchedulerSession } from './schedulerSessionStartup';

export function startPlayheadScheduler(): void;
export function startPlayheadScheduler(
    preparedInitial: PreparedInitialBrowserPlayback,
    onRoll?: (contextSeconds: number, beat: number) => void
): Promise<boolean>;
export function startPlayheadScheduler(
    preparedInitial?: PreparedInitialBrowserPlayback,
    onRoll?: (contextSeconds: number, beat: number) => void
): void | Promise<boolean>;
export function startPlayheadScheduler(
    preparedInitial?: PreparedInitialBrowserPlayback,
    onRoll?: (contextSeconds: number, beat: number) => void
): void | Promise<boolean> {
    return startSchedulerSession(preparedInitial, onRoll);
}

// Vite HMR: dispose all scheduler holders before this module is replaced so a
// reload never leaves an orphaned worker ticking against stale closures or a
// pool of GainNodes bound to a discarded AudioContext. Registered here — not in
// disposePlayheadScheduler.ts — because this is the scheduler module in the
// production import graph (via transportControls), so the hook actually runs;
// editing any module this file imports (schedulerSession, the scheduling
// helpers) invalidates this module and fires the hook, matching the coverage
// the pre-split monolith had.
import.meta.hot?.dispose(() => {
    disposePlayheadScheduler();
});
