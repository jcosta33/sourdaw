import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
} from '../../stores/externalPluginActivationStore';
import { defaultPluginSafeStartState, pluginSafeStartStore } from '../../stores/pluginSafeStartStore';

import { type ExternalPluginActivationResult } from './externalPluginActivationTasks';

const SAFE_START_DISABLED_MESSAGE = 'Switched off for safe start — settings and automation are preserved.';

/**
 * Skip loading an external plugin when the safe-start policy withholds it.
 * Leaves `loadedExternalInstances` untouched so save capture preserves `externalStateChunk`.
 */
export function trySkipExternalPluginForSafeStart(input: {
    instanceId: string;
    pluginId: string;
}): ExternalPluginActivationResult | null {
    const state = pluginSafeStartStore.value ?? defaultPluginSafeStartState;
    if (state.allowedInstanceIds.includes(input.instanceId)) {
        return null;
    }
    const isSkipped =
        state.policy.mode === 'skip-all' ||
        (state.policy.mode === 'skip-plugins' && state.policy.skippedPluginIds.includes(input.pluginId));
    if (!isSkipped) {
        return null;
    }
    externalPluginActivationStore.update((activationState) => {
        const current = activationState ?? defaultExternalPluginActivationState;
        return {
            ...current,
            byInstanceId: {
                ...current.byInstanceId,
                [input.instanceId]: { status: 'disabled', message: SAFE_START_DISABLED_MESSAGE },
            },
        };
    });
    return { status: 'disabled', message: SAFE_START_DISABLED_MESSAGE };
}
