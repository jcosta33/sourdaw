import { beginSafeStartPluginLoad } from '../../repositories/pluginBridge/beginSafeStartPluginLoad';
import { endSafeStartPluginLoad } from '../../repositories/pluginBridge/endSafeStartPluginLoad';

/**
 * Provide a `beforeLoad` hook that records the safe-start crash marker inside
 * `serializePluginLifecycle` immediately before native load, and clears that
 * marker in `finally` only when a load was attempted.
 */
export async function runWithSafeStartPluginLoadMarker<Result>(
    input: { instanceId: string; pluginId: string; pluginName?: string },
    run: (beforeLoad: () => Promise<void> | undefined) => Promise<Result>
): Promise<Result> {
    const markerState = { loadAttempted: false };

    function beforeLoad(): Promise<void> | undefined {
        markerState.loadAttempted = true;
        return beginSafeStartPluginLoad({
            instanceId: input.instanceId,
            pluginId: input.pluginId,
            pluginName: input.pluginName ?? input.pluginId,
        });
    }

    try {
        return await run(beforeLoad);
    } finally {
        if (markerState.loadAttempted) {
            await endSafeStartPluginLoad(input.instanceId);
        }
    }
}
