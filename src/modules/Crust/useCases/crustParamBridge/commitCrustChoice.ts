import { type Device, resolveEligibleDeviceWriteTarget, type Track, trackStore } from '#/modules/Arrangement/stores';
import { derivedDeviceParameterValue, getDevicePatchOwnerIncarnation } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../models/CrustPatch';

import { algorithmFromStyle } from './algorithmFromStyle';
import { encodeCrustValue, paramBatcher } from './helpers';

type ChoiceWrite = { paramId: string; value: number };
type Baseline = { present: boolean; value: number | undefined };
type OwnerIncarnation = NonNullable<ReturnType<typeof getDevicePatchOwnerIncarnation>>;

type ChoiceOrigin = {
    trackId: string;
    deviceId: string;
    owner: OwnerIncarnation;
    root: string;
    project: ReturnType<typeof captureProjectTransitionAuthority>;
    deviceIds: readonly string[];
    frozen: Track['frozen'];
};

const pendingByDevice = new Map<string, Promise<void>>();

function findCrustOwner(trackId: string, deviceId: string): { track: Track; device: Device } | undefined {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (!track || device?.type !== 'crust') {
        return undefined;
    }
    return { track, device };
}

function captureOrigin(deviceId: string): { origin: ChoiceOrigin; device: Device } | undefined {
    const root = captureProjectRootIdentity();
    const project = captureProjectTransitionAuthority();
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const found = findCrustOwner(target.trackId, deviceId);
    const owner = getDevicePatchOwnerIncarnation({ trackId: target.trackId, deviceId });
    if (!found || !owner) {
        return undefined;
    }
    return {
        origin: {
            trackId: target.trackId,
            deviceId,
            owner,
            root,
            project,
            deviceIds: found.track.devices.map((candidate) => candidate.id),
            frozen: found.track.frozen,
        },
        device: found.device,
    };
}

function sameDeviceOrder(expected: readonly string[], devices: readonly Device[]): boolean {
    return expected.length === devices.length && devices.every((candidate, index) => candidate.id === expected[index]);
}

function originMatchesCurrent(origin: ChoiceOrigin): Device | undefined {
    if (!origin.project.isCurrent() || captureProjectRootIdentity() !== origin.root) {
        return undefined;
    }
    const target = resolveEligibleDeviceWriteTarget(origin.deviceId);
    if (target.status !== 'eligible' || target.trackId !== origin.trackId) {
        return undefined;
    }
    const found = findCrustOwner(origin.trackId, origin.deviceId);
    if (!found || found.track.frozen !== origin.frozen || !sameDeviceOrder(origin.deviceIds, found.track.devices)) {
        return undefined;
    }
    const owner = getDevicePatchOwnerIncarnation({ trackId: origin.trackId, deviceId: origin.deviceId });
    if (
        owner?.trackObjectId !== origin.owner.trackObjectId ||
        owner.deviceObjectId !== origin.owner.deviceObjectId
    ) {
        return undefined;
    }
    return found.device;
}

function isInForce(saved: Readonly<Record<string, number>>, key: keyof CrustPatch, encoded: number): boolean {
    const played =
        (Object.hasOwn(saved, key) ? saved[key] : undefined) ??
        derivedDeviceParameterValue('crust', key, saved) ??
        encodeCrustValue(key, DEFAULT_CRUST_PATCH[key]);
    return played === encoded;
}

function choiceWrite<Key extends keyof CrustPatch>(
    saved: Readonly<Record<string, number>>,
    key: Key,
    value: CrustPatch[Key],
    encodedValue: number
): ChoiceWrite | null {
    if (!isInForce(saved, key, encodedValue)) {
        return { paramId: key, value: encodedValue };
    }
    if (key !== 'style' || typeof value !== 'string') {
        return null;
    }

    // Picking the current style again brings back its algorithm after another was chosen.
    const encodedAlgorithm = encodeCrustValue('algorithm', algorithmFromStyle(value));
    if (typeof encodedAlgorithm !== 'number' || isInForce(saved, 'algorithm', encodedAlgorithm)) {
        return null;
    }
    return { paramId: 'algorithm', value: encodedAlgorithm };
}

function readBaseline(saved: Readonly<Record<string, number>>, paramId: string): Baseline {
    const present = Object.hasOwn(saved, paramId);
    return { present, value: present ? saved[paramId] : undefined };
}

/**
 * Commit a switch or choice as one guarded, per-device serialized undo step.
 */
export function commitCrustChoice<Key extends keyof CrustPatch>(
    deviceId: string,
    key: Key,
    value: CrustPatch[Key],
    encodedValue: number
): Promise<void> {
    const captured = captureOrigin(deviceId);
    if (!captured) {
        return Promise.resolve();
    }

    paramBatcher.cancel(`${deviceId}:${key}`);
    if (key === 'style') {
        paramBatcher.cancel(`${deviceId}:algorithm`);
    }

    const previous = pendingByDevice.get(deviceId);
    let initialWrite: ChoiceWrite | null = null;
    let initialBaseline: Baseline | null = null;
    if (!previous) {
        initialWrite = choiceWrite(captured.device.parameterValues, key, value, encodedValue);
        if (!initialWrite) {
            return Promise.resolve();
        }
        initialBaseline = readBaseline(captured.device.parameterValues, initialWrite.paramId);
    }

    const task = (async () => {
        let write = initialWrite;
        let baseline = initialBaseline;
        if (previous) {
            await previous.catch(() => undefined);
            const currentDevice = originMatchesCurrent(captured.origin);
            if (!currentDevice) {
                return;
            }
            write = choiceWrite(currentDevice.parameterValues, key, value, encodedValue);
            if (!write) {
                return;
            }
            baseline = readBaseline(currentDevice.parameterValues, write.paramId);
        }
        if (!write || !baseline) {
            return;
        }

        const runtime = captureDeviceParameterRuntimeWriteAuthority(captured.origin.trackId, deviceId, write.paramId);
        try {
            await executeUserAppAction(
                {
                    type: 'setDeviceParameter',
                    payload: {
                        deviceId,
                        paramId: write.paramId,
                        value: write.value,
                        expectedTrackId: captured.origin.trackId,
                        expectedDeviceType: 'crust',
                        expectedDeviceIds: captured.origin.deviceIds,
                        expectedTrackFrozen: captured.origin.frozen,
                        expectedValuePresent: baseline.present,
                        ...(baseline.present ? { expectedValue: baseline.value } : {}),
                        automationRecordingPolicy: 'suppressed',
                    },
                },
                {
                    shouldExecute: () => originMatchesCurrent(captured.origin) !== undefined && runtime.canCommit(),
                    deviceParameterRuntimeAuthority: {
                        trackId: captured.origin.trackId,
                        deviceId,
                        paramId: write.paramId,
                        owner: runtime.owner,
                        isCurrent: runtime.canCommit,
                    },
                }
            );
        } catch (error) {
            notifyUser(error instanceof Error ? error.message : 'Crust parameter change failed', 'error');
        } finally {
            runtime.release();
        }
    })().finally(() => {
        if (pendingByDevice.get(deviceId) === task) {
            pendingByDevice.delete(deviceId);
        }
    });

    pendingByDevice.set(deviceId, task);
    return task;
}
