import { logger } from '#/infra/logger/appLogger';

import { onPluginGuiClosed } from '../../repositories/pluginBridge/onPluginGuiClosed';

import { pluginGuiOpenAttempts, pluginGuiShownWindowLabels, recordPluginGuiState } from './pluginGuiState';

/**
 * The single live subscription, or `null` when none is running. Held as the
 * in-flight promise so concurrent opens cannot start a second listener while the
 * first is still resolving.
 */
let subscription: Promise<() => void> | null = null;

/**
 * Ensure the `plugin-gui-closed` subscription is live, so an editor the OS ended
 * stops being shown as open.
 *
 * Idempotent: the first open starts it and every later one reuses it. If
 * subscribing fails the slot is released so a later open retries rather than
 * leaving every OS-initiated close permanently unheard.
 */
export function watchPluginGuiClosed(): void {
    if (subscription) {
        return;
    }

    subscription = onPluginGuiClosed((closed) => {
        // An open still waiting for its answer describes the window the OS just
        // closed; recording its label lets the answer be matched to this report.
        const opening = pluginGuiOpenAttempts.get(closed.instance_id);
        if (opening) {
            opening.closedWindowLabels.add(closed.window_label);
        }
        // A report names one window. A different label already shown belongs to
        // a newer editor, so this is an older window's close arriving late and
        // must not take the live editor's open state.
        const shownWindowLabel = pluginGuiShownWindowLabels.get(closed.instance_id);
        if (shownWindowLabel !== undefined && shownWindowLabel !== closed.window_label) {
            return;
        }
        recordPluginGuiState(closed.instance_id, { isOpen: false });
        pluginGuiShownWindowLabels.delete(closed.instance_id);
    }).catch((error: unknown) => {
        subscription = null;
        logger.warn(`Failed to subscribe to native plugin editor closes: ${String(error)}`);
        return () => {};
    });
}
