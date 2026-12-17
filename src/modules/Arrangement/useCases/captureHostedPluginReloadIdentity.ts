import { resolveEligibleDeviceWriteTarget } from '../stores/resolveEligibleDeviceWriteTarget';
import { trackStore, type Device } from '../stores/trackStore';

import { hostedPluginProjectIdentity } from './hostedPluginProjectIdentity';

/** The saved device that asked to recover a native runtime, checked again after a lifecycle wait. */
export function captureHostedPluginReloadIdentity(projectId: string | undefined, trackId: string, device: Device) {
    if (!projectId) {
        return undefined;
    }
    const { id: deviceId, externalPluginId, externalInstanceId, externalStateChunk } = device;
    return {
        projectId,
        deviceId,
        isCurrent(): boolean {
            if (hostedPluginProjectIdentity.read() !== projectId) {
                return false;
            }
            const owner = resolveEligibleDeviceWriteTarget(deviceId);
            if (owner.status !== 'eligible' || owner.trackId !== trackId) {
                return false;
            }
            const current = trackStore.value?.tracks
                .find((track) => track.id === trackId)
                ?.devices.find((candidate) => candidate.id === deviceId);
            return (
                current?.type === 'external-plugin' &&
                current.externalPluginId === externalPluginId &&
                current.externalInstanceId === externalInstanceId &&
                current.externalStateChunk === externalStateChunk
            );
        },
    };
}
