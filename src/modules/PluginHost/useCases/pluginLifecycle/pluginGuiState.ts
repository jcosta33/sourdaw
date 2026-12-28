import { defaultPluginGuiState, pluginGuiStore, type PluginGuiStatus } from '../../stores/pluginGuiStore';

/**
 * One open whose native answer has not arrived yet.
 */
export type PluginGuiOpenAttempt = {
    closedByOs: boolean;
};

/**
 * The open waiting for its native answer, by instance. Per-instance lifecycle
 * serialization lets one open run at a time, so a later attempt takes the slot
 * only after this one has left it. The OS-close report looks up the attempt
 * already running when it arrives; an open that has not started yet — including
 * one already queued behind the open that created the closed window — is not
 * here, so when its turn comes after the report it opens a new editor and
 * records that result normally.
 */
export const pluginGuiOpenAttempts = new Map<string, PluginGuiOpenAttempt>();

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
