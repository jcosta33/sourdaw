import { defaultPluginGuiState, pluginGuiStore, type PluginGuiStatus } from '../../stores/pluginGuiStore';

/**
 * One open whose native answer has not arrived yet, with the labels of the
 * windows the OS reported closed while it was outstanding. The answer names
 * the window it opened, so only an answer for one of those labels describes an
 * editor the OS has already ended.
 */
export type PluginGuiOpenAttempt = {
    closedWindowLabels: Set<string>;
};

/**
 * The open waiting for its native answer, by instance. Per-instance lifecycle
 * serialization lets one open run at a time, so a later attempt takes the slot
 * only after this one has left it. An open that has not started yet — including
 * one already queued behind the open that created the closed window — is not
 * here, so when its turn comes after a report it opens a new editor and records
 * that result normally.
 */
export const pluginGuiOpenAttempts = new Map<string, PluginGuiOpenAttempt>();

/**
 * The host window label of the editor the recorded `isOpen: true` state
 * describes, by instance. A successful open records its label; a close or an
 * open that left no window removes it, while an already-open refusal leaves
 * whatever label was already there. An OS-close report for a different label is
 * about an opening that has since been replaced, so it must not close the
 * editor the rack currently shows.
 */
export const pluginGuiShownWindowLabels = new Map<string, string>();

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
