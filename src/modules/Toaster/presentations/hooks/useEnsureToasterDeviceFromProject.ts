import { useEffect } from 'react';

import { resolveEligibleDeviceWriteTarget, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';

import { type ToasterState } from '../../stores/toasterStore';
import { ensureToasterDeviceFromProject } from '../../useCases/ensureToasterDeviceFromProject';

function findDeviceInTracks(
    tracks: readonly Track[] | undefined,
    deviceId: string
): Track['devices'][number] | undefined {
    if (!tracks) {
        return undefined;
    }
    for (const track of tracks) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (device) {
            return device;
        }
    }
    return undefined;
}

export function useEnsureToasterDeviceFromProject(
    deviceId: string,
    instances: Record<string, ToasterState>,
    trackState: TrackStoreState | undefined
): void {
    const hasInstance = instances[deviceId] !== undefined;
    const projectDevice = findDeviceInTracks(trackState?.tracks, deviceId);
    const hasProjectDevice = projectDevice !== undefined;
    const projectDeviceState = projectDevice?.deviceState;
    const isEligible = resolveEligibleDeviceWriteTarget(deviceId).status === 'eligible';

    useEffect(() => {
        ensureToasterDeviceFromProject(deviceId);
    }, [deviceId, hasInstance, hasProjectDevice, projectDeviceState, isEligible]);
}
