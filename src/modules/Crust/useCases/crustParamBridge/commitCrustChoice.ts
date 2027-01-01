import { type Device, resolveEligibleDeviceWriteTarget, type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    derivedDeviceParameterValue,
    getDevicePatchOwnerIncarnation,
    linkedDeviceParameterValues,
} from '#/modules/Arrangement/useCases';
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
type LinkedBaseline = Baseline & { paramId: string };
type OwnerIncarnation = NonNullable<ReturnType<typeof getDevicePatchOwnerIncarnation>>;
type SetDeviceParameterPayload = Extract<
    Parameters<typeof executeUserAppAction>[0],
    { type: 'setDeviceParameter' }
>['payload'];

type ChoiceOrigin = {
    trackId: string;
    deviceId: string;
    owner: OwnerIncarnation;
    root: string;
    project: ReturnType<typeof captureProjectTransitionAuthority>;
    deviceIds: readonly string[];
    frozen: Track['frozen'];
};

type ChoicePlan = {
    write: ChoiceWrite;
    baseline: Baseline;
    linkedBaselines: readonly LinkedBaseline[];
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
    if (owner?.trackObjectId !== origin.owner.trackObjectId || owner.deviceObjectId !== origin.owner.deviceObjectId) {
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

function readLinkedBaselines(saved: Readonly<Record<string, number>>, write: ChoiceWrite): readonly LinkedBaseline[] {
    return Object.keys(linkedDeviceParameterValues('crust', write.paramId, write.value)).map((paramId) => ({
        paramId,
        ...readBaseline(saved, paramId),
    }));
}

function linkedBaselinesMatch(saved: Readonly<Record<string, number>>, baselines: readonly LinkedBaseline[]): boolean {
    return baselines.every((baseline) => {
        const present = Object.hasOwn(saved, baseline.paramId);
        return present === baseline.present && (!present || Object.is(saved[baseline.paramId], baseline.value));
    });
}

function planChoiceCommit<Key extends keyof CrustPatch>(
    saved: Readonly<Record<string, number>>,
    key: Key,
    value: CrustPatch[Key],
    encodedValue: number
): ChoicePlan | null {
    const write = choiceWrite(saved, key, value, encodedValue);
    if (!write) {
        return null;
    }
    return {
        write,
        baseline: readBaseline(saved, write.paramId),
        linkedBaselines: readLinkedBaselines(saved, write),
    };
}

function captureRuntimeAuthorities(trackId: string, deviceId: string, write: ChoiceWrite) {
    const primary = captureDeviceParameterRuntimeWriteAuthority(trackId, deviceId, write.paramId);
    const linked = Object.keys(linkedDeviceParameterValues('crust', write.paramId, write.value)).map((linkedParamId) =>
        captureDeviceParameterRuntimeWriteAuthority(trackId, deviceId, linkedParamId, primary.owner)
    );
    return {
        owner: primary.owner,
        canCommit: () => primary.canCommit() && linked.every((authority) => authority.canCommit()),
        release: () => {
            for (const authority of linked) {
                authority.release();
            }
            primary.release();
        },
    };
}

function buildChoicePayload(origin: ChoiceOrigin, write: ChoiceWrite, baseline: Baseline): SetDeviceParameterPayload {
    const payload: SetDeviceParameterPayload = {
        deviceId: origin.deviceId,
        paramId: write.paramId,
        value: write.value,
        expectedTrackId: origin.trackId,
        expectedDeviceType: 'crust',
        expectedDeviceIds: origin.deviceIds,
        expectedTrackFrozen: origin.frozen,
        expectedValuePresent: baseline.present,
        automationRecordingPolicy: 'suppressed',
    };
    if (baseline.present) {
        payload.expectedValue = baseline.value;
    }
    return payload;
}

async function executeChoiceCommit(origin: ChoiceOrigin, plan: ChoicePlan): Promise<void> {
    const runtime = captureRuntimeAuthorities(origin.trackId, origin.deviceId, plan.write);
    try {
        await executeUserAppAction(
            {
                type: 'setDeviceParameter',
                payload: buildChoicePayload(origin, plan.write, plan.baseline),
            },
            {
                shouldExecute: () => {
                    const liveDevice = originMatchesCurrent(origin);
                    if (!liveDevice || !runtime.canCommit()) {
                        return false;
                    }
                    if (!linkedBaselinesMatch(liveDevice.parameterValues, plan.linkedBaselines)) {
                        notifyUser('Crust parameter changed before this edit could be applied.', 'warning');
                        return false;
                    }
                    return true;
                },
                shouldCommit: () => originMatchesCurrent(origin) !== undefined && runtime.canCommit(),
                deviceParameterRuntimeAuthority: {
                    trackId: origin.trackId,
                    deviceId: origin.deviceId,
                    paramId: plan.write.paramId,
                    owner: runtime.owner,
                    isCurrent: () => originMatchesCurrent(origin) !== undefined && runtime.canCommit(),
                },
            }
        );
    } catch (error) {
        notifyUser(error instanceof Error ? error.message : 'Crust parameter change failed', 'error');
    } finally {
        runtime.release();
    }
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
    let initialPlan: ChoicePlan | null = null;
    if (!previous) {
        initialPlan = planChoiceCommit(captured.device.parameterValues, key, value, encodedValue);
        if (!initialPlan) {
            return Promise.resolve();
        }
    }

    const task = (async () => {
        let plan = initialPlan;
        if (previous) {
            await Promise.allSettled([previous]);
            const currentDevice = originMatchesCurrent(captured.origin);
            if (!currentDevice) {
                return;
            }
            plan = planChoiceCommit(currentDevice.parameterValues, key, value, encodedValue);
        }
        if (!plan) {
            return;
        }
        await executeChoiceCommit(captured.origin, plan);
    })().finally(() => {
        if (pendingByDevice.get(deviceId) === task) {
            pendingByDevice.delete(deviceId);
        }
    });

    pendingByDevice.set(deviceId, task);
    return task;
}
