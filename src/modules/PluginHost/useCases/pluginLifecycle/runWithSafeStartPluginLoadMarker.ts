import { beginSafeStartPluginLoad } from '../../repositories/pluginBridge/beginSafeStartPluginLoad';
import { endSafeStartPluginLoad } from '../../repositories/pluginBridge/endSafeStartPluginLoad';

/**
 * Bracket native plugin load and state restore with the main-process crash marker.
 * `beginSafeStartPluginLoad` is awaited before `fn` runs on desktop, while off-desktop
 * `fn` starts synchronously without yielding an extra microtask.
 */
export function runWithSafeStartPluginLoadMarker<T>(
    input: { instanceId: string; pluginId: string; pluginName?: string },
    fn: () => Promise<T>
): Promise<T> {
    const pendingMarker = beginSafeStartPluginLoad({
        instanceId: input.instanceId,
        pluginId: input.pluginId,
        pluginName: input.pluginName ?? input.pluginId,
    });
    const run = (): Promise<T> => {
        let result: Promise<T>;
        try {
            result = fn();
        } catch (error) {
            void endSafeStartPluginLoad(input.instanceId);
            return Promise.reject(error);
        }
        return result.finally(() => {
            void endSafeStartPluginLoad(input.instanceId);
        });
    };
    if (pendingMarker === undefined) {
        return run();
    }
    return pendingMarker.then(run);
}
