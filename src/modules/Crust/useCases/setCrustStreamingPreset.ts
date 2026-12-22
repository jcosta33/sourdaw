import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCrustStreamingPreset } from '../models/CrustPatch';

import { readCrustOwnerIdentities } from './readCrustFactoryPresetTarget';

const latestChoiceByDevice = new Map<string, symbol>();

/**
 * Persist one addressed Crust device's loudness target (`streamingPreset`) in
 * its version-1 `deviceState` chunk. Guards only `deviceState` (not the full
 * device) so the panel's simultaneous `ceiling` parameter write can succeed.
 */
export async function setCrustStreamingPreset(deviceId: string, presetId: string): Promise<void> {
    if (!isCrustStreamingPreset(presetId)) {
        return;
    }
    const owner = trackStore.value?.tracks.find((track) =>
        track.devices.some((candidate) => candidate.id === deviceId && candidate.type === 'crust')
    );
    const device = owner?.devices.find((candidate) => candidate.id === deviceId && candidate.type === 'crust');
    if (!owner || !device) {
        return;
    }
    const identities = readCrustOwnerIdentities(owner.id, deviceId);
    if (!identities) {
        return;
    }
    const prior = device.deviceState;
    if (prior && prior.version !== 1) {
        notifyUser('This Crust loudness target was saved by a newer version and cannot be changed here.', 'warning');
        return;
    }
    const choice = Symbol();
    latestChoiceByDevice.set(deviceId, choice);
    const projectIdentity = captureProjectIdentity();
    const capturedObjectId = identities.deviceObjectId;
    const capturedDeviceState = canonicalJson(prior ?? null);
    try {
        await executeUserAppAction(
            {
                type: 'setDeviceState',
                payload: {
                    deviceId,
                    state: { version: 1, data: { ...prior?.data, streamingPreset: presetId } },
                },
            },
            {
                skipMacroRecording: true,
                shouldExecute: () => {
                    if (latestChoiceByDevice.get(deviceId) !== choice) {
                        return false;
                    }
                    const currentOwner = trackStore.value?.tracks.find((track) =>
                        track.devices.some((candidate) => candidate.id === deviceId && candidate.type === 'crust')
                    );
                    const currentDevice = currentOwner?.devices.find(
                        (candidate) => candidate.id === deviceId && candidate.type === 'crust'
                    );
                    if (
                        captureProjectIdentity() === projectIdentity &&
                        currentOwner?.id === owner.id &&
                        currentDevice?.type === 'crust' &&
                        readCrustOwnerIdentities(owner.id, deviceId)?.deviceObjectId === capturedObjectId &&
                        canonicalJson(currentDevice.deviceState ?? null) === capturedDeviceState
                    ) {
                        return true;
                    }
                    notifyUser(
                        'This Crust device changed before the loudness target could be saved. Try again.',
                        'warning'
                    );
                    return false;
                },
            }
        );
    } finally {
        if (latestChoiceByDevice.get(deviceId) === choice) {
            latestChoiceByDevice.delete(deviceId);
        }
    }
}
