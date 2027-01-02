import { defaultPluginSafeStartState, pluginSafeStartStore } from '../../stores/pluginSafeStartStore';

/**
 * Consume the armed flag when a project switch completes so a newly armed
 * safe-start policy applies to the incoming project, while any subsequent switch
 * without a freshly armed policy resets back to normal mode.
 */
export function reconcilePluginSafeStartOnProjectSwitch(): void {
    const current = pluginSafeStartStore.value ?? defaultPluginSafeStartState;
    if (current.armedForNextSwitch) {
        pluginSafeStartStore.set({
            ...current,
            armedForNextSwitch: false,
        });
        return;
    }
    pluginSafeStartStore.set({
        ...defaultPluginSafeStartState,
        ownerToken: current.ownerToken,
    });
}
