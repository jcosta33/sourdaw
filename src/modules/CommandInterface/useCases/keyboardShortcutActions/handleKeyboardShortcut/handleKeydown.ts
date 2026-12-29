import { inject } from '#/infra/di/inject';
import { CommandEventBus } from '#/modules/Command/useCases';
import { loopStationStore } from '#/modules/SessionLauncher/stores';

import { shortcutStore } from '../../../stores/shortcutStore';

import { aiLeaderShortcut } from './aiLeaderChord';
import { executeShortcutAction } from './shortcutActionDispatch';
import { resolveShortcut } from './shortcutAdmission';
import { handleWorkspaceKeyShortcut } from './workspaceKeyShortcuts';

import type { KeyDescriptor } from './keyDescriptor';

export type { KeyDescriptor, KeyTarget } from './keyDescriptor';

/**
 * Handles a keydown event by mapping it to the appropriate action.
 * Returns `true` if the caller should call `preventDefault()`.
 */
export const handleKeydown = inject({ eventBus: CommandEventBus })(({ eventBus }) => {
    return function handleKeydown(desc: KeyDescriptor): boolean {
        if (aiLeaderShortcut.keydown(desc)) {
            return true;
        }

        // Check shortcut store first for ALL keys (including those with modifiers)
        const { definitions, customMappings } = shortcutStore.value ?? {
            definitions: [],
            customMappings: {},
        };
        const loopStationArmed = loopStationStore.value?.armed === true;

        const resolved = resolveShortcut(desc, definitions, customMappings, loopStationArmed);
        if (resolved.kind === 'execute') {
            return executeShortcutAction(resolved.action, desc.key);
        }
        if (resolved.kind === 'consume') {
            return true;
        }
        if (resolved.kind === 'stop') {
            return false;
        }
        return handleWorkspaceKeyShortcut(desc, eventBus);
    };
});
