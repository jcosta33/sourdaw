import { beginSafeStartPluginLoad } from '../../repositories/pluginBridge/beginSafeStartPluginLoad';
import { endSafeStartPluginLoad } from '../../repositories/pluginBridge/endSafeStartPluginLoad';

/**
 * Provide a `beforeLoad` hook that records the safe-start crash marker inside
 * `serializePluginLifecycle` immediately before native load, and clears that
 * marker in `finally` only when a load was attempted.
 */
export function runWithSafeStartPluginLoadMarker<T>(
    input: { instanceId: string; pluginId: string; pluginName?: string },
    fn: (beforeLoad: () => Promise<void> | undefined) => Promise<T>
): Promise<T> {
    let loadAttempted = false;
    const beforeLoad = (): Promise<void> | undefined => {
        loadAttempted = true;
        return beginSafeStartPluginLoad({
            instanceId: input.instanceId,
            pluginId: input.pluginId,
            pluginName: input.pluginName ?? input.pluginId,
        });
    };
    return fn(beforeLoad).finally(() => {
        if (loadAttempted) {
            return endSafeStartPluginLoad(input.instanceId);
        }
        return undefined;
    });
}
