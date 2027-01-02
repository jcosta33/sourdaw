import { defaultPluginSafeStartState, pluginSafeStartStore } from '../../stores/pluginSafeStartStore';

type DisarmPluginSafeStartOptions = {
    ownerToken?: number;
    resetToNormal?: boolean;
};

/**
 * Clear `armedForNextSwitch` (and optionally reset to normal) only when the
 * caller's `ownerToken` still owns the current safe-start policy state.
 */
export function disarmPluginSafeStartForNextSwitch(options?: DisarmPluginSafeStartOptions): void {
    const current = pluginSafeStartStore.value ?? defaultPluginSafeStartState;
    if (options?.ownerToken !== undefined && current.ownerToken !== options.ownerToken) {
        return;
    }
    if (options?.resetToNormal === true) {
        pluginSafeStartStore.set({
            policy: { mode: 'normal' },
            allowedInstanceIds: [],
            armedForNextSwitch: false,
            ownerToken: current.ownerToken,
        });
        return;
    }
    if (!current.armedForNextSwitch) {
        return;
    }
    pluginSafeStartStore.set({
        ...current,
        armedForNextSwitch: false,
    });
}
