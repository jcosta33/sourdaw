import { captureDeviceParameterRuntimeWriteAuthority, updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { captureProjectIdentity, captureProjectRootIdentity } from '#/modules/CrdtDocument/stores';
import { projectTransitionEpoch } from '#/modules/Project/stores';
import { type AppAction } from '#/utils/handlerContract';

import {
    clampDeviceParameterValue,
    findDeviceParameterDefault,
    isInternalDeviceParameter,
} from '../../../models/DeviceParameterLaw';
import { derivedDeviceParameterValue, linkedDeviceParameterValues } from '../../../models/LinkedParametersByDeviceType';
import { valueWhenParameterIsAbsent } from '../../../models/valueWhenParameterIsAbsent';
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
    if (target.status !== 'eligible') return undefined;
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (!track || !device || isInternalDeviceParameter({ deviceType: device.type, paramId })) return undefined;
    const playingValue = (id: string) =>
        device.parameterValues[id] ??
        derivedDeviceParameterValue(device.type, id, device.parameterValues) ??
        valueWhenParameterIsAbsent(device, id);
    const sourceValue = playingValue(paramId);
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
            playingValue: playingValue(id),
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

export function beginMappedDeviceParameterGesture(deviceId: string, paramId: string, runtimeOwner?: symbol) {
    const starting = readWitness(deviceId, paramId);
    if (!starting || starting.frozen || starting.playingValue === undefined || !Number.isFinite(starting.playingValue))
        return undefined;
    const root = captureProjectRootIdentity();
    const project = captureProjectIdentity();
    const transition = projectTransitionEpoch.captureEditAuthority();
    if (!transition.isCurrent()) return undefined;
    const runtime = captureDeviceParameterRuntimeWriteAuthority(starting.trackId, deviceId, paramId, runtimeOwner);
    const linkedRuntime = Object.keys(
        linkedDeviceParameterValues(starting.deviceType, paramId, starting.playingValue)
    ).map((linkedParamId) => ({
        paramId: linkedParamId,
        authority: captureDeviceParameterRuntimeWriteAuthority(
            starting.trackId,
            deviceId,
            linkedParamId,
            runtime.owner
        ),
    }));
    const recording = captureTouchAutomationRecordingAuthority(starting.trackId, `${deviceId}:${paramId}`);
    const projectCurrent = () =>
        transition.isCurrent() && captureProjectIdentity() === project && captureProjectRootIdentity() === root;
    const readCurrent = () => (projectCurrent() ? readWitness(deviceId, paramId) : undefined);
    const matches = (expected: Witness) => {
        const current = readCurrent();
        return current !== undefined && sameWitness(expected, current);
    };
    let expected = starting;
    let recordingReleased = false;
    let preview: ReturnType<typeof beginDeviceParameterPreview> | undefined;
    let value: number | undefined;
    let closed = false;
    const canUse = () =>
        !closed &&
        projectCurrent() &&
        runtime.canCommit() &&
        (preview === undefined || preview.owns()) &&
        matches(expected);
    const previewKey = JSON.stringify([root, starting.trackId, deviceId, paramId]);

    return {
        target: { trackId: starting.trackId, deviceId, paramId },
        affectedParamIds: [paramId, ...linkedRuntime.map((linked) => linked.paramId)],
        readAffectedWitness: (affectedParamId: string) =>
            projectCurrent() ? readWitness(deviceId, affectedParamId) : undefined,
        startingWitness: starting,
        expectedWitness: () => expected,
        isProjectCurrent: () => !closed && projectCurrent(),
        ownsRuntime(affectedParamId = paramId) {
            const authority =
                affectedParamId === paramId
                    ? runtime
                    : linkedRuntime.find((linked) => linked.paramId === affectedParamId)?.authority;
            return (
                !closed &&
                projectCurrent() &&
                preview?.owns() === true &&
                authority?.isCurrent() === true &&
                authority.canCommit()
            );
        },
        rebaseWithReceipt(nextByParamId: ReadonlyMap<string, Witness>) {
            if (closed || !projectCurrent()) return false;
            const source = nextByParamId.get(paramId);
            const linked = expected.linked.map((previous) => {
                const next = nextByParamId.get(previous.paramId);
                if (!next) return previous;
                return {
                    paramId: previous.paramId,
                    present: next.present,
                    value: next.value,
                    playingValue: next.playingValue,
                };
            });
            const used = [source, ...expected.linked.map(({ paramId: id }) => nextByParamId.get(id))];
            if (
                used.some(
                    (witness) => witness && (!sameTarget(starting, witness) || witness.frozen !== starting.frozen)
                )
            )
                return false;
            const projected: Witness = {
                ...expected,
                present: source?.present ?? expected.present,
                value: source ? source.value : expected.value,
                playingValue: source ? source.playingValue : expected.playingValue,
                linked,
            };
            if (!matches(projected)) return false;
            expected = projected;
            return true;
        },
        releaseTouch() {
            if (recordingReleased) return;
            recordingReleased = true;
            if (projectCurrent()) recording.release();
            else recording.discard();
        },
        readWitness: readCurrent,
        plannedValue(actions: readonly AppAction[], affectedParamId = paramId) {
            const planned = getPlannedDevicePatchState({
                deviceId,
                trackId: starting.trackId,
                parameterIds: [affectedParamId],
                context: { actions, actionIndex: actions.length },
            });
            if (
                !planned ||
                planned.deviceType !== starting.deviceType ||
                planned.frozen !== (starting.frozen ?? false) ||
                planned.deviceIds.length !== starting.deviceIds.length ||
                planned.deviceIds.some((id, index) => id !== starting.deviceIds[index])
            )
                return undefined;
            const next = planned.state.parameterValues[affectedParamId];
            if (next === undefined) return undefined;
            return { present: next !== null, value: next === null ? undefined : next };
        },
        matches,
        shouldExecute: () => !closed && projectCurrent(),
        sample(rawValue: number): number | undefined {
            if (!Number.isFinite(rawValue) || !canUse()) return undefined;
            const accepted = clampDeviceParameterValue({ deviceType: starting.deviceType, paramId, value: rawValue });
            if (!preview) {
                preview = beginDeviceParameterPreview(previewKey, runtime.owner, canUse);
            }
            value = accepted;
            if (
                !setDeviceParameter(deviceId, paramId, accepted, {
                    transient: true,
                    runtimeOwner: runtime.owner,
                    automationRecordingOwner: recording.owner,
                })
            )
                return undefined;
            preview.update(accepted);
            return accepted;
        },
        plan(earlierActions: readonly AppAction[]) {
            if (value === undefined || closed || !projectCurrent() || !matches(expected))
                return { kind: 'unavailable' } as const;
            const planned = getPlannedDevicePatchState({
                deviceId,
                trackId: starting.trackId,
                parameterIds: [paramId],
                context: { actions: earlierActions, actionIndex: earlierActions.length },
            });
            if (
                !planned ||
                planned.deviceType !== starting.deviceType ||
                planned.frozen !== (starting.frozen ?? false) ||
                planned.deviceIds.length !== starting.deviceIds.length ||
                planned.deviceIds.some((id, index) => id !== starting.deviceIds[index])
            ) {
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
            const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
                type: 'setDeviceParameter',
                payload: {
                    deviceId,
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
            return {
                kind: 'action',
                action,
                deviceParameterRuntimeAuthority: {
                    trackId: starting.trackId,
                    deviceId,
                    paramId,
                    owner: runtime.owner,
                    isCurrent: () =>
                        projectCurrent() &&
                        runtime.canCommit() &&
                        linkedRuntime.every(({ authority }) => authority.canCommit()),
                },
            } as const;
        },
        finish() {
            if (closed) return;
            closed = true;
            try {
                if (!recordingReleased) {
                    recordingReleased = true;
                    if (projectCurrent()) recording.release();
                    else recording.discard();
                }
                const current = readCurrent();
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
                        setDeviceParameter(deviceId, paramId, current.playingValue, {
                            transient: true,
                            automationRecordingPolicy: 'suppressed',
                            runtimeOwner: runtime.owner,
                        });
                    } else {
                        for (const linked of linkedRuntime) {
                            const linkedCurrent = readWitness(deviceId, linked.paramId);
                            if (
                                linked.authority.isCurrent() &&
                                linked.authority.canCommit() &&
                                linkedCurrent?.playingValue !== undefined
                            ) {
                                updateDeviceParam(
                                    starting.trackId,
                                    deviceId,
                                    linked.paramId,
                                    linkedCurrent.playingValue,
                                    runtime.owner
                                );
                            }
                        }
                    }
                }
            } finally {
                preview?.release();
                runtime.release();
                for (const linked of linkedRuntime) linked.authority.release();
            }
        },
    };
}
