import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type CrustStreamingPreset, isCrustStreamingPreset } from '../models/CrustPatch';

import { readCrustFactoryPresetTarget } from './readCrustFactoryPresetTarget';

type CrustTargetOwner = NonNullable<ReturnType<typeof readCrustFactoryPresetTarget>>;

type PendingStreamingPreset = { choice: symbol; promise: Promise<boolean> };

const latestChoiceByDevice = new Map<string, symbol>();
const pendingByDevice = new Map<string, PendingStreamingPreset>();

function isStreamingPresetOwnerCurrent(
    deviceId: string,
    owner: CrustTargetOwner,
    projectIdentity: unknown,
    capturedDeviceState: string
): boolean {
    const current = readCrustFactoryPresetTarget(deviceId);
    return (
        captureProjectIdentity() === projectIdentity &&
        current !== null &&
        current.trackId === owner.trackId &&
        current.trackObjectId === owner.trackObjectId &&
        current.deviceObjectId === owner.deviceObjectId &&
        valuesEqual(current.deviceIds, owner.deviceIds) &&
        canonicalJson(current.state.deviceState ?? null) === capturedDeviceState
    );
}

async function commitStreamingPreset(
    deviceId: string,
    presetId: CrustStreamingPreset,
    choice: symbol
): Promise<boolean> {
    const owner = readCrustFactoryPresetTarget(deviceId);
    if (!owner) {
        notifyUser('Could not change the loudness target. The Crust device is no longer editable.', 'warning');
        return false;
    }
    const prior = owner.state.deviceState;
    if (prior && prior.version !== 1) {
        notifyUser('This Crust loudness target was saved by a newer version and cannot be changed here.', 'warning');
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
                    if (isStreamingPresetOwnerCurrent(deviceId, owner, projectIdentity, capturedDeviceState)) {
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
        const message = isAppActionCommittedError(error)
            ? 'The loudness target was saved, but Crust could not finish applying it.'
            : 'Could not save the loudness target.';
        notifyUser(message, isAppActionCommittedError(error) ? 'warning' : 'error');
        return false;
    }
    return status.committed && latestChoiceByDevice.get(deviceId) === choice;
}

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
    const previous = pendingByDevice.get(deviceId)?.promise;

    const task = (async (): Promise<boolean> => {
        try {
            if (previous) {
                try {
                    await previous;
                } catch (error) {
                    logger.error(new Error('Prior Crust loudness target write failed', { cause: error }));
                }
            }
            if (latestChoiceByDevice.get(deviceId) !== choice) {
                return false;
            }
            return await commitStreamingPreset(deviceId, presetId, choice);
        } finally {
            if (pendingByDevice.get(deviceId)?.choice === choice) {
                pendingByDevice.delete(deviceId);
            }
            if (latestChoiceByDevice.get(deviceId) === choice) {
                latestChoiceByDevice.delete(deviceId);
            }
        }
    })();

    pendingByDevice.set(deviceId, { choice, promise: task });
    return task;
}
