import { defaultPluginSafeStartState, pluginSafeStartStore } from '../../stores/pluginSafeStartStore';

/**
 * Clear `armedForNextSwitch` once the target project load settles while
 * preserving the active safe-start policy and per-instance overrides.
 */
export function disarmPluginSafeStartForNextSwitch(): void {
    const current = pluginSafeStartStore.value ?? defaultPluginSafeStartState;
    if (!current.armedForNextSwitch) {
        return;
    }
    pluginSafeStartStore.set({
        ...current,
        armedForNextSwitch: false,
    });
}
