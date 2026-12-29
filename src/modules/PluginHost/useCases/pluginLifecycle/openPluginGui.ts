import { notifyUser } from '#/utils/Notification/notifyUser';

import { openPluginGui as openPluginGuiRepo } from '../../repositories/pluginBridge/openPluginGui';

import {
    pluginGuiOpenAttempts,
    pluginGuiShownWindowLabels,
    recordPluginGuiState,
    type PluginGuiOpenAttempt,
} from './pluginGuiState';
import { serializePluginLifecycle } from './serializePluginLifecycle';
import { watchPluginGuiClosed } from './watchPluginGuiClosed';

/**
 * The native host's only refusal for an open whose editor already has a live
 * window. It is emitted from one site, which runs only after the shell answered
 * that the window exists, so the refusal itself is the proof the editor is up.
 */
const ALREADY_OPEN_REFUSAL = 'Plugin GUI is already open';

/**
 * Open a plugin's GUI window and record what happened to it.
 *
 * The open is what starts listening for the OS closing that window again: until
 * an editor exists that subscription has nothing to report, and the watch is
 * idempotent, so every later open reuses the first one.
 *
 * Serialized against this instance's other lifecycle work, like every other
 * per-instance operation. The rack's control has no pending state, so a
 * double-click issues two calls against one window label; run concurrently they
 * settle in either order and the later refusal outlives the earlier success,
 * leaving the store claiming closed while the window is on screen.
 *
 * A refusal is recorded rather than thrown, and the host's own reason is kept
 * with it and shown as a notification. The caller is a control in the device
 * rack with nowhere to catch, and a control that swallowed the refusal would
 * read as one that does nothing. An already-open refusal is the one failure that
 * leaves the window on screen, so it records as open and notifies nothing:
 * recording it as closed would strand the rack's toggle offering an open the
 * host then refuses forever.
 *
 * An answer that names a window the OS reported closed while the answer was on
 * its way back describes an editor that is already gone. Recording the close
 * here as well covers a report that could not record it while an older window
 * label was still shown; an answer for a different window records normally.
 */
export function openPluginGui(instanceId: string): Promise<void> {
    watchPluginGuiClosed();

    return serializePluginLifecycle(instanceId, async () => {
        const opening: PluginGuiOpenAttempt = { closedWindowLabels: new Set() };
        pluginGuiOpenAttempts.set(instanceId, opening);
        try {
            const info = await openPluginGuiRepo(instanceId);
            // An answer for a window whose OS close was reported while the answer
            // was outstanding describes an editor that is already gone. The report
            // may have been ignored while an older shown label was still recorded,
            // so the answer itself records the close.
            const closedWhileOpening = info.is_open && opening.closedWindowLabels.has(info.window_label);
            if (closedWhileOpening) {
                recordPluginGuiState(instanceId, { isOpen: false });
                pluginGuiShownWindowLabels.delete(instanceId);
            } else {
                // No window and no refusal to quote — a runtime with no native host
                // answers this way, and "still closed" is the whole of what is known.
                recordPluginGuiState(instanceId, { isOpen: info.is_open });
                if (info.is_open) {
                    pluginGuiShownWindowLabels.set(instanceId, info.window_label);
                } else {
                    pluginGuiShownWindowLabels.delete(instanceId);
                }
            }
        } catch (error: unknown) {
            const refusal = error instanceof Error ? error.message : String(error);
            // Every other failure destroyed the window this open had created on
            // the native side before giving up, so "closed" stays truthful for
            // them; only the already-open refusal leaves a window behind.
            const isAlreadyOpen = refusal === ALREADY_OPEN_REFUSAL;
            // A refusal names no window. If the OS reported a close while this
            // attempt waited for its answer, the refusal cannot prove an editor
            // is still there; the close report's record stays.
            if (!(isAlreadyOpen && opening.closedWindowLabels.size > 0)) {
                recordPluginGuiState(instanceId, { isOpen: isAlreadyOpen, error: refusal });
            }
            if (!isAlreadyOpen) {
                pluginGuiShownWindowLabels.delete(instanceId);
                notifyUser(refusal, 'error');
            }
        } finally {
            if (pluginGuiOpenAttempts.get(instanceId) === opening) {
                pluginGuiOpenAttempts.delete(instanceId);
            }
        }
    });
}
