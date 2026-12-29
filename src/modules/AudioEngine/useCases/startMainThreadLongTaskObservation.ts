import { startMainThreadLongTaskObserver } from '../repositories/engineDiagnostics/observeMainThreadLongTasks';

/**
 * Registers the main-thread long-task observer for the life of the process.
 *
 * Wraps the repository call so the app reaches it through the module's
 * use-case entry point, never the repository directly. The returned stop
 * function is discarded: nothing tears this registration down while the app
 * is running, so there is no caller for it.
 */
export function startMainThreadLongTaskObservation(): void {
    startMainThreadLongTaskObserver();
}
