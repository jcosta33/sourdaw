import { defaultPluginGuiState, pluginGuiStore, type PluginGuiStatus } from '../../stores/pluginGuiStore';

/**
 * One open whose native answer has not arrived yet.
 */
export type PluginGuiOpenAttempt = {
    closedByOs: boolean;
};

/**
 * The open waiting for its answer, or none. Per-instance lifecycle
 * serialization lets one open run at a time, so a later attempt takes the slot
 * only after this one has left it.
 */
const openAttempts = new Map<string, PluginGuiOpenAttempt>();

/**
 * Register the open that is about to ask the host for this instance's editor.
 * Starting after an OS-close report is what makes a reopen win: only the
 * attempt already running when the report arrives is that report's editor.
 */
export function beginPluginGuiOpen(instanceId: string): PluginGuiOpenAttempt {
    const attempt: PluginGuiOpenAttempt = { closedByOs: false };
    openAttempts.set(instanceId, attempt);
    return attempt;
}

/**
 * Drop the attempt once its answer has been accounted for.
 */
export function endPluginGuiOpen(instanceId: string, attempt: PluginGuiOpenAttempt): void {
    if (openAttempts.get(instanceId) === attempt) {
        openAttempts.delete(instanceId);
    }
}

/**
 * Record that the OS ended this instance's editor, and mark the open still
 * waiting for its answer: that answer describes the window the OS closed, so
 * it must not record that window open again. An open that has not started yet —
 * including one already queued behind the open that created the closed window —
 * has no window for this report to close; when its turn comes after this report
 * it opens a new editor and records that result normally.
 */
export function recordPluginGuiClosedByOs(instanceId: string): void {
    const attempt = openAttempts.get(instanceId);
    if (attempt) {
        attempt.closedByOs = true;
    }
    recordPluginGuiState(instanceId, { isOpen: false });
}

/**
 * Record what one plugin instance's editor is now doing.
 *
 * Every arrival writes through here — this app opening or closing the window,
 * the host refusing to, and the OS ending the window with nothing asking —
 * because the rack's control reads one state and a second writer is how the
 * control starts disagreeing with the screen.
 *
 * The status is stated by the caller rather than inferred, because the two parts
 * come apart: a close that was refused and an open refused as already open
 * leave the editor open *and* carry an error, and a failed open that destroyed
 * its own window leaves it closed.
 */
export function recordPluginGuiState(instanceId: string, status: PluginGuiStatus): void {
    pluginGuiStore.update((state) => {
        const current = state ?? defaultPluginGuiState;
        return {
            ...current,
            byInstanceId: { ...current.byInstanceId, [instanceId]: status },
        };
    });
}
