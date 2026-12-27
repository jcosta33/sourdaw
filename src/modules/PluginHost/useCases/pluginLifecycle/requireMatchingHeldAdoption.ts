import { type PluginInstance } from '../../repositories/pluginBridge/types';

import { type loadPlugin } from './loadPlugin';
import { type settleOvertakenActivation } from './settleOvertakenActivation';

export function requireMatchingHeldAdoption(
    { instanceId, pluginId }: { instanceId: string; pluginId: string },
    previous: ReturnType<typeof settleOvertakenActivation>,
    identity: Parameters<typeof loadPlugin>[2],
    instance: PluginInstance
): void {
    if (previous.heldLoad === null || instance.disposition !== 'adopted') {
        return;
    }
    const { adoptedFor, heldLoad } = previous;
    if (
        !adoptedFor ||
        !identity ||
        adoptedFor.projectId !== identity.projectId ||
        adoptedFor.deviceId !== identity.deviceId ||
        adoptedFor.stateChunk !== identity.stateChunk ||
        instance.instance_id !== instanceId ||
        adoptedFor.pluginId !== pluginId ||
        instance.plugin_id !== heldLoad.loadPluginId
    ) {
        throw new Error('The saved plugin identity changed during recovery.');
    }
}
