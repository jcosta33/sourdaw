import { type captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { type captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { captureProjectIdentity, captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';
import { projectTransitionEpoch } from '#/modules/Project/stores';
import { type AppAction } from '#/utils/handlerContract';

import {
    clampDeviceParameterValue,
    findDeviceParameterDefault,
    isInternalDeviceParameter,
} from '../../../models/DeviceParameterLaw';
import { derivedDeviceParameterValue, linkedDeviceParameterValues } from '../../../models/LinkedParametersByDeviceType';
import { type Device } from '../../../models/Track';
import { valueWhenParameterIsAbsent } from '../../../models/ValueWhenParameterIsAbsent';
import { resolveEligibleDeviceWriteTarget } from '../../../stores/resolveEligibleDeviceWriteTarget';
import { trackStore } from '../../../stores/trackStore';
import { getPlannedDevicePatchState } from '../getPlannedDevicePatchState';

import { beginDeviceParameterPreview } from './beginDeviceParameterPreview';
import { setDeviceParameter } from './setDeviceParameter';

type Witness = {
    trackId: string;
    deviceId: string;
    deviceType: string;
    deviceIds: readonly string[];
    frozen: boolean | undefined;
    present: boolean;
    value: number | undefined;
    playingValue: number | undefined;
    linked: readonly {
        paramId: string;
        present: boolean;
        value: number | undefined;
        playingValue: number | undefined;
    }[];
};

function readWitness(deviceId: string, paramId: string): Witness | undefined {
    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return undefined;
    }
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (!track || !device || isInternalDeviceParameter({ deviceType: device.type, paramId })) {
        return undefined;
    }
    function playingValue(targetDevice: Device, id: string) {
        return (
            targetDevice.parameterValues[id] ??
            derivedDeviceParameterValue(targetDevice.type, id, targetDevice.parameterValues) ??
            valueWhenParameterIsAbsent(targetDevice, id)
        );
    }
    const sourceValue = playingValue(device, paramId);
    const linkedIds =
        sourceValue === undefined ? [] : Object.keys(linkedDeviceParameterValues(device.type, paramId, sourceValue));
    return {
        trackId: track.id,
        deviceId,
        deviceType: device.type,
        deviceIds: track.devices.map(({ id }) => id),
        frozen: track.frozen,
        present: Object.hasOwn(device.parameterValues, paramId),
        value: device.parameterValues[paramId],
        playingValue: sourceValue,
        linked: linkedIds.map((id) => ({
            paramId: id,
            present: Object.hasOwn(device.parameterValues, id),
            value: device.parameterValues[id],
            playingValue: playingValue(device, id),
        })),
    };
}

function sameTarget(a: Witness, b: Witness): boolean {
    return (
        a.trackId === b.trackId &&
        a.deviceId === b.deviceId &&
        a.deviceType === b.deviceType &&
        a.deviceIds.length === b.deviceIds.length &&
        a.deviceIds.every((id, index) => id === b.deviceIds[index])
    );
}

function sameWitness(a: Witness, b: Witness): boolean {
    return (
        sameTarget(a, b) &&
        a.frozen === b.frozen &&
        a.present === b.present &&
        Object.is(a.value, b.value) &&
        Object.is(a.playingValue, b.playingValue) &&
        a.linked.length === b.linked.length &&
        a.linked.every((linked, index) => {
            const other = b.linked[index];
            return (
                other !== undefined &&
                linked.paramId === other.paramId &&
                linked.present === other.present &&
                Object.is(linked.value, other.value) &&
                Object.is(linked.playingValue, other.playingValue)
            );
        })
    );
}

function projectWitnessFromReceipt(
    expected: Witness,
    paramId: string,
    nextByParamId: ReadonlyMap<string, Witness>,
    starting: Witness
): Witness | undefined {
    const source = nextByParamId.get(paramId);
    const linked = expected.linked.map((previous) => {
        const next = nextByParamId.get(previous.paramId);
        if (!next) {
            return previous;
        }
        return {
            paramId: previous.paramId,
            present: next.present,
            value: next.value,
            playingValue: next.playingValue,
        };
    });
    const used = [source, ...expected.linked.map(({ paramId: id }) => nextByParamId.get(id))];
    if (used.some((witness) => witness && (!sameTarget(starting, witness) || witness.frozen !== starting.frozen))) {
        return undefined;
    }
    return {
        ...expected,
        present: source?.present ?? expected.present,
        value: source ? source.value : expected.value,
        playingValue: source ? source.playingValue : expected.playingValue,
        linked,
    };
}

function readMatchingPlannedDevice(starting: Witness, paramId: string, actions: readonly AppAction[]) {
    const planned = getPlannedDevicePatchState({
        deviceId: starting.deviceId,
        trackId: starting.trackId,
        parameterIds: [paramId],
        context: { actions, actionIndex: actions.length },
    });
    if (
        !planned ||
        planned.deviceType !== starting.deviceType ||
        planned.frozen !== (starting.frozen ?? false) ||
        planned.deviceIds.length !== starting.deviceIds.length ||
        planned.deviceIds.some((id, index) => id !== starting.deviceIds[index])
    ) {
        return undefined;
    }
    return planned;
}

function createParameterAction(starting: Witness, paramId: string, value: number, previous: number | null | undefined) {
    const present = previous !== null && previous !== undefined;
    const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
        type: 'setDeviceParameter',
        payload: {
            deviceId: starting.deviceId,
            paramId,
            value,
            automationRecordingPolicy: 'suppressed',
            expectedTrackId: starting.trackId,
            expectedDeviceType: starting.deviceType,
            expectedDeviceIds: starting.deviceIds,
            expectedTrackFrozen: starting.frozen,
            expectedValuePresent: present,
            expectedValue: present ? previous : undefined,
        },
    };
    return action;
}

function planMappedParameterWrite({
    starting,
    paramId,
    value,
    expected,
    earlierActions,
}: {
    starting: Witness;
    paramId: string;
    value: number;
    expected: Witness;
    earlierActions: readonly AppAction[];
}) {
    const planned = readMatchingPlannedDevice(starting, paramId, earlierActions);
    if (!planned) {
        return { kind: 'unavailable' } as const;
    }
    const previous = planned.state.parameterValues[paramId];
    const present = previous !== null && previous !== undefined;
    const defaultValue = findDeviceParameterDefault({ deviceType: starting.deviceType, paramId });
    if (
        (present && previous === value) ||
        (!present &&
            value === defaultValue &&
            Object.keys(linkedDeviceParameterValues(starting.deviceType, paramId, value)).length > 0) ||
        (earlierActions.length === 0 && value === expected.playingValue)
    ) {
        return { kind: 'no-write' } as const;
    }
    return { kind: 'action', action: createParameterAction(starting, paramId, value, previous) } as const;
}

type RuntimeAuthority = ReturnType<typeof captureDeviceParameterRuntimeWriteAuthority>;
type Preview = ReturnType<typeof beginDeviceParameterPreview>;

type MappedPreviewState = { preview?: Preview; value?: number; closed: boolean; recordingReleased: boolean };

function sampleMappedDeviceParameter(
    rawValue: number,
    siblingPreviews: ReadonlyMap<string, number> | undefined,
    context: MappedGestureContext,
    { canUse, state }: { canUse: () => boolean; state: MappedPreviewState }
): number | undefined {
    const { starting, paramId, previewKey, runtime, recording } = context;
    if (!Number.isFinite(rawValue) || !canUse()) {
        return undefined;
    }
    const accepted = clampDeviceParameterValue({ deviceType: starting.deviceType, paramId, value: rawValue });
    if (!state.preview) {
        state.preview = beginDeviceParameterPreview(previewKey, runtime.owner, canUse);
    }
    state.value = accepted;
    if (
        !setDeviceParameter(starting.deviceId, paramId, accepted, {
            transient: true,
            siblingPreviews,
            runtimeOwner: runtime.owner,
            automationRecordingOwner: recording.owner,
        })
    ) {
        return undefined;
    }
    state.preview.update(accepted);
    return accepted;
}

type RestoreInput = {
    starting: Witness;
    paramId: string;
    current: Witness | undefined;
    value: number | undefined;
    preview: Preview | undefined;
    runtime: RuntimeAuthority;
    linkedRuntime: { paramId: string; authority: RuntimeAuthority }[];
};

function restoreLinkedDevicePreviews({
    starting,
    linkedRuntime,
    runtime,
}: Pick<RestoreInput, 'starting' | 'linkedRuntime' | 'runtime'>) {
    for (const linked of linkedRuntime) {
        const linkedCurrent = readWitness(starting.deviceId, linked.paramId);
        if (linked.authority.isCurrent() && linked.authority.canCommit() && linkedCurrent?.playingValue !== undefined) {
            setDeviceParameter(starting.deviceId, linked.paramId, linkedCurrent.playingValue, {
                transient: true,
                automationRecordingPolicy: 'suppressed',
                runtimeOwner: runtime.owner,
            });
        }
    }
}

function restoreOwnedDevicePreview({
    starting,
    paramId,
    current,
    value,
    preview,
    runtime,
    linkedRuntime,
}: RestoreInput) {
    if (
        value !== undefined &&
        preview?.owns() &&
        runtime.isCurrent() &&
        runtime.canCommit() &&
        current &&
        sameTarget(starting, current) &&
        current.playingValue !== undefined &&
        current.playingValue !== value
    ) {
        if (linkedRuntime.every(({ authority }) => authority.isCurrent() && authority.canCommit())) {
            setDeviceParameter(starting.deviceId, paramId, current.playingValue, {
                transient: true,
                automationRecordingPolicy: 'suppressed',
                runtimeOwner: runtime.owner,
            });
        } else {
            restoreLinkedDevicePreviews({ starting, runtime, linkedRuntime });
        }
    }
}

type CaptureDependencies = {
    captureRuntimeAuthority: typeof captureDeviceParameterRuntimeWriteAuthority;
    captureRecordingAuthority: typeof captureTouchAutomationRecordingAuthority;
};

function captureMappedGestureContext(
    deviceId: string,
    paramId: string,
    runtimeOwner: symbol | undefined,
    dependencies: CaptureDependencies
) {
    const starting = readWitness(deviceId, paramId);
    if (!starting || starting.playingValue === undefined || !Number.isFinite(starting.playingValue)) {
        return undefined;
    }
    const root = captureProjectRootIdentity();
    const project = captureProjectIdentity();
    const transition = projectTransitionEpoch.captureEditAuthority();
    if (!transition.isCurrent()) {
        return undefined;
    }
    const runtime = dependencies.captureRuntimeAuthority(starting.trackId, deviceId, paramId, runtimeOwner);
    const linkedRuntime = Object.keys(
        linkedDeviceParameterValues(starting.deviceType, paramId, starting.playingValue)
    ).map((linkedParamId) => ({
        paramId: linkedParamId,
        authority: dependencies.captureRuntimeAuthority(starting.trackId, deviceId, linkedParamId, runtime.owner),
    }));
    const recording = dependencies.captureRecordingAuthority(starting.trackId, `${deviceId}:${paramId}`);
    function projectCurrent() {
        return transition.isCurrent() && captureProjectIdentity() === project && captureProjectRootIdentity() === root;
    }
    function readCurrent() {
        return projectCurrent() ? readWitness(deviceId, paramId) : undefined;
    }
    function matches(expected: Witness) {
        const current = readCurrent();
        return current !== undefined && sameWitness(expected, current);
    }
    const previewKey = JSON.stringify([root, starting.trackId, deviceId, paramId]);
    return {
        starting,
        deviceId,
        paramId,
        runtime,
        linkedRuntime,
        recording,
        projectCurrent,
        readCurrent,
        matches,
        previewKey,
    };
}

function finishMappedParameterGesture(
    context: NonNullable<ReturnType<typeof captureMappedGestureContext>>,
    state: MappedPreviewState,
    releaseTouch: () => void
) {
    if (state.closed) {
        return;
    }
    state.closed = true;
    try {
        releaseTouch();
        const current = context.readCurrent();
        restoreOwnedDevicePreview({
            starting: context.starting,
            paramId: context.paramId,
            current,
            value: state.value,
            preview: state.preview,
            runtime: context.runtime,
            linkedRuntime: context.linkedRuntime,
        });
    } finally {
        state.preview?.release();
        context.runtime.release();
        for (const linked of context.linkedRuntime) {
            linked.authority.release();
        }
    }
}

type MappedGestureContext = NonNullable<ReturnType<typeof captureMappedGestureContext>>;

function canSettleMappedPreview(context: MappedGestureContext, state: MappedPreviewState): boolean {
    return (
        !state.closed &&
        context.projectCurrent() &&
        state.value !== undefined &&
        state.preview?.owns() === true &&
        context.runtime.canCommit()
    );
}

function ownsMappedRuntime(context: MappedGestureContext, state: MappedPreviewState, affectedParamId: string) {
    let authority = context.runtime;
    if (affectedParamId !== context.paramId) {
        const linked = context.linkedRuntime.find((item) => item.paramId === affectedParamId);
        if (!linked) {
            return false;
        }
        authority = linked.authority;
    }
    return (
        !state.closed &&
        context.projectCurrent() &&
        state.preview?.owns() === true &&
        authority.isCurrent() &&
        authority.canCommit()
    );
}

function readMappedPlannedValue(starting: Witness, affectedParamId: string, actions: readonly AppAction[]) {
    const planned = readMatchingPlannedDevice(starting, affectedParamId, actions);
    if (!planned) {
        return undefined;
    }
    const next = planned.state.parameterValues[affectedParamId];
    if (next === undefined) {
        return undefined;
    }
    return { present: next !== null, value: next === null ? undefined : next };
}

function createMappedCommitAuthority(context: MappedGestureContext) {
    return {
        trackId: context.starting.trackId,
        deviceId: context.deviceId,
        paramId: context.paramId,
        owner: context.runtime.owner,
        isCurrent: () =>
            context.projectCurrent() &&
            context.runtime.canCommit() &&
            context.linkedRuntime.every(({ authority }) => authority.canCommit()),
    };
}

function planMappedGesture(
    context: MappedGestureContext,
    state: MappedPreviewState,
    expected: Witness,
    earlierActions: readonly AppAction[]
) {
    if (state.value === undefined || state.closed || !context.projectCurrent() || !context.matches(expected)) {
        return { kind: 'unavailable' } as const;
    }
    const planned = planMappedParameterWrite({
        starting: context.starting,
        paramId: context.paramId,
        value: state.value,
        expected,
        earlierActions,
    });
    if (planned.kind !== 'action') {
        return planned;
    }
    return {
        kind: 'action',
        action: planned.action,
        deviceParameterRuntimeAuthority: createMappedCommitAuthority(context),
    } as const;
}

function beginMappedDeviceParameterGesture(
    deviceId: string,
    paramId: string,
    runtimeOwner: symbol | undefined,
    dependencies: CaptureDependencies
) {
    const context = captureMappedGestureContext(deviceId, paramId, runtimeOwner, dependencies);
    if (!context) {
        return undefined;
    }
    const { starting, runtime, linkedRuntime, recording, projectCurrent, readCurrent, matches } = context;
    let expected = starting;
    const state: MappedPreviewState = { closed: false, recordingReleased: false };
    function releaseTouch() {
        if (state.recordingReleased) {
            return;
        }
        state.recordingReleased = true;
        if (projectCurrent()) {
            recording.release();
        } else {
            recording.discard();
        }
    }
    function canUse() {
        return (
            !state.closed &&
            projectCurrent() &&
            runtime.canCommit() &&
            (state.preview === undefined || state.preview.owns()) &&
            matches(expected)
        );
    }
    return {
        target: { trackId: starting.trackId, deviceId, paramId },
        affectedParamIds: [paramId, ...linkedRuntime.map((linked) => linked.paramId)],
        readAffectedWitness: (affectedParamId: string) =>
            projectCurrent() ? readWitness(deviceId, affectedParamId) : undefined,
        startingWitness: starting,
        expectedWitness: () => expected,
        isProjectCurrent: () => !state.closed && projectCurrent(),
        canSettlePreview: () => canSettleMappedPreview(context, state),
        ownsRuntime(affectedParamId = paramId) {
            return ownsMappedRuntime(context, state, affectedParamId);
        },
        rebaseWithReceipt(nextByParamId: ReadonlyMap<string, Witness>) {
            if (state.closed || !projectCurrent()) {
                return false;
            }
            const projected = projectWitnessFromReceipt(expected, paramId, nextByParamId, starting);
            if (!projected) {
                return false;
            }
            if (!matches(projected)) {
                return false;
            }
            expected = projected;
            return true;
        },
        releaseTouch,
        readWitness: readCurrent,
        plannedValue(actions: readonly AppAction[], affectedParamId = paramId) {
            return readMappedPlannedValue(starting, affectedParamId, actions);
        },
        matches,
        shouldExecute: () => !state.closed && projectCurrent(),
        previewValue() {
            return ownsMappedRuntime(context, state, paramId) && matches(expected) ? state.value : undefined;
        },
        sample(rawValue: number, siblingPreviews?: ReadonlyMap<string, number>): number | undefined {
            return sampleMappedDeviceParameter(rawValue, siblingPreviews, context, { canUse, state });
        },
        plan(earlierActions: readonly AppAction[]) {
            return planMappedGesture(context, state, expected, earlierActions);
        },
        finish() {
            finishMappedParameterGesture(context, state, releaseTouch);
        },
    };
}

export function createMappedDeviceParameterGesture(dependencies: CaptureDependencies) {
    return (deviceId: string, paramId: string, runtimeOwner?: symbol) =>
        beginMappedDeviceParameterGesture(deviceId, paramId, runtimeOwner, dependencies);
}
