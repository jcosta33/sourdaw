import { useEffect } from 'react';

import { resolveEligibleDeviceWriteTarget, type Track, type TrackStoreState } from '#/modules/Arrangement/stores';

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
    hasInstance: boolean,
    trackState: TrackStoreState | undefined
): void {
    const projectDevice = findDeviceInTracks(trackState?.tracks, deviceId);
    const hasProjectDevice = projectDevice !== undefined;
    const projectDeviceState = projectDevice?.deviceState;
    const isEligible = resolveEligibleDeviceWriteTarget(deviceId).status === 'eligible';

    useEffect(() => {
        ensureToasterDeviceFromProject(deviceId);
    }, [deviceId, hasInstance, hasProjectDevice, projectDeviceState, isEligible]);
}
