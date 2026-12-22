import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { isCrustStreamingPreset } from '../models/CrustPatch';

import { readCrustFactoryPresetTarget } from './readCrustFactoryPresetTarget';

const latestChoiceByDevice = new Map<string, symbol>();
const pendingByDevice = new Map<string, Promise<boolean>>();

/**
 * Persist one addressed Crust device's loudness target (`streamingPreset`) in
 * its version-1 `deviceState` chunk. Serializes rapid picks per device, guards
 * against frozen/replaced/stale owners, and returns `true` only when committed
 * while still the latest choice for `deviceId`.
 */
export function setCrustStreamingPreset(deviceId: string, presetId: string): Promise<boolean> {
    if (!isCrustStreamingPreset(presetId)) {
        return Promise.resolve(false);
    }
    const choice = Symbol();
    latestChoiceByDevice.set(deviceId, choice);
    const previous = pendingByDevice.get(deviceId);

    const task = (async (): Promise<boolean> => {
        try {
            await previous?.catch(() => undefined);
            if (latestChoiceByDevice.get(deviceId) !== choice) {
                return false;
            }
            const owner = readCrustFactoryPresetTarget(deviceId);
            if (!owner) {
                notifyUser('Could not change the loudness target. The Crust device is no longer editable.', 'warning');
                return false;
            }
            const prior = owner.state.deviceState;
            if (prior && prior.version !== 1) {
                notifyUser(
                    'This Crust loudness target was saved by a newer version and cannot be changed here.',
                    'warning'
                );
                return false;
            }
            const projectIdentity = captureProjectIdentity();
            const capturedDeviceState = canonicalJson(prior ?? null);
            const status: { committed: boolean } = { committed: false };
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
                        onCommitted: () => {
                            status.committed = true;
                        },
                        shouldExecute: () => {
                            if (latestChoiceByDevice.get(deviceId) !== choice) {
                                return false;
                            }
                            const current = readCrustFactoryPresetTarget(deviceId);
                            if (
                                captureProjectIdentity() === projectIdentity &&
                                current !== null &&
                                current.trackId === owner.trackId &&
                                current.trackObjectId === owner.trackObjectId &&
                                current.deviceObjectId === owner.deviceObjectId &&
                                valuesEqual(current.deviceIds, owner.deviceIds) &&
                                canonicalJson(current.state.deviceState ?? null) === capturedDeviceState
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
            } catch (error) {
                logger.error(new Error('Crust loudness target update failed', { cause: error }));
                if (isAppActionCommittedError(error)) {
                    notifyUser('The loudness target was saved, but Crust could not finish applying it.', 'warning');
                    return false;
                }
                notifyUser('Could not save the loudness target.', 'error');
                return false;
            }
            return status.committed && latestChoiceByDevice.get(deviceId) === choice;
        } finally {
            if (pendingByDevice.get(deviceId) === task) {
                pendingByDevice.delete(deviceId);
            }
            if (latestChoiceByDevice.get(deviceId) === choice) {
                latestChoiceByDevice.delete(deviceId);
            }
        }
    })();

    pendingByDevice.set(deviceId, task);
    return task;
}
