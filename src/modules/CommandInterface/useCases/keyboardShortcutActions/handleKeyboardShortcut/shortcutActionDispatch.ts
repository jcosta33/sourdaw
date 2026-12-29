import { executeUserAppAction } from '#/modules/Command/useCases';

import { selectedClipDuplicateShortcut } from '../clipShortcuts/selectedClipDuplicateShortcut';

import { aiLeaderShortcut } from './aiLeaderChord';
import { editingCallbackShortcuts } from './callbackShortcuts/editingCallbackShortcuts';
import { ghostClipCallbackShortcuts } from './callbackShortcuts/ghostClipCallbackShortcuts';
import { loopStationPadShortcut } from './callbackShortcuts/loopStationPadCallbackShortcuts';
import { playbackCallbackShortcuts } from './callbackShortcuts/playbackCallbackShortcuts';
import { workspaceCallbackShortcuts } from './callbackShortcuts/workspaceCallbackShortcuts';

import type { ShortcutAction } from '../../../stores/shortcutStore';

type CallbackHandler = (key: string) => boolean;

// NOTE: there is no `clearClipSelection` callback id — its only producer was
// the `workspace.clearClipSelection` shortcut definition, which was removed as
// a dead `Escape` alias (transport.stopPlayback owns `Escape` and clears the
// selection first). `clearClipSelection` is still used by the `stopPlayback`
// and `deleteSelection` handlers.
function mergeCallbackTables(tables: Array<Record<string, CallbackHandler>>): Record<string, CallbackHandler> {
    const combined: Record<string, CallbackHandler> = {};
    for (const table of tables) {
        for (const [id, handler] of Object.entries(table)) {
            if (Object.hasOwn(combined, id)) {
                throw new Error(`Duplicate keyboard shortcut callback id: ${id}`);
            }
            combined[id] = handler;
        }
    }
    return combined;
}

const combinedCallbackShortcuts = mergeCallbackTables([
    playbackCallbackShortcuts,
    editingCallbackShortcuts,
    workspaceCallbackShortcuts,
    ghostClipCallbackShortcuts,
    aiLeaderShortcut.callbacks,
]);

export function executeShortcutAction(action: ShortcutAction, key: string): boolean {
    switch (action.type) {
        case 'appAction': {
            if (selectedClipDuplicateShortcut.apply(action.action)) {
                return true;
            }
            void executeUserAppAction(action.action);
            return true;
        }
        case 'callback': {
            if (Object.hasOwn(combinedCallbackShortcuts, action.id)) {
                const handler = combinedCallbackShortcuts[action.id];
                if (handler) {
                    return handler(key);
                }
            }
            return loopStationPadShortcut.trigger(action.id);
        }
        default:
            return false;
    }
}
