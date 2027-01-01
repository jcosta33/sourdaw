import { type Device } from '#/modules/Arrangement/stores';
import { type executeUserAppAction } from '#/modules/Command/useCases';

import { type Baseline, type HeldPreview, type ParamOrigin, proofParamOrigin } from './proofParamOrigin';

type RawParamAction = Extract<Parameters<typeof executeUserAppAction>[0], { type: 'setDeviceParameter' }>;

export type SetDeviceParameterAction = {
    type: 'setDeviceParameter';
    payload: RawParamAction['payload'] & { expectedValuePresent: boolean };
};

export type CommitPlan =
    { status: 'invalid' } | { status: 'noop' } | { status: 'ready'; actions: SetDeviceParameterAction[] };

function buildSetDeviceParameterAction(input: {
    origin: ParamOrigin;
    paramId: string;
    value: number;
    baseline: Baseline;
}): SetDeviceParameterAction {
    const { origin, paramId, value, baseline } = input;
    const payload: SetDeviceParameterAction['payload'] = {
        deviceId: origin.deviceId,
        paramId,
        value,
        expectedTrackId: origin.trackId,
        expectedDeviceType: 'proof',
        expectedDeviceIds: origin.deviceIds,
        expectedTrackFrozen: origin.frozen,
        expectedValuePresent: baseline.present,
        automationRecordingPolicy: 'suppressed',
    };
    if (baseline.present) {
        payload.expectedValue = baseline.value;
    }
    return { type: 'setDeviceParameter', payload };
}

function areHeldEntriesCurrent(takenHeld: ReadonlyMap<string, HeldPreview>, liveDevice: Device): boolean {
    for (const held of takenHeld.values()) {
        if (!proofParamOrigin.heldIsCurrent(held, liveDevice)) {
            return false;
        }
    }
    return true;
}

function evaluateCandidateWrite(input: {
    origin: ParamOrigin;
    liveDevice: Device;
    paramId: string;
    value: number;
    forceWriteAllKeys: boolean;
}): { present: boolean; effectiveChange: boolean; action?: SetDeviceParameterAction } {
    const { origin, liveDevice, paramId, value, forceWriteAllKeys } = input;
    const baseline = proofParamOrigin.readBaseline(liveDevice.parameterValues, paramId);
    const effectiveBaseline = baseline.present ? baseline.value : proofParamOrigin.readAbsentValue(liveDevice, paramId);
    const sameValue = effectiveBaseline === value || Object.is(effectiveBaseline, value);
    if (!sameValue) {
        return {
            present: baseline.present,
            effectiveChange: true,
            action: buildSetDeviceParameterAction({ origin, paramId, value, baseline }),
        };
    }
    if (forceWriteAllKeys && !baseline.present) {
        return {
            present: false,
            effectiveChange: false,
            action: buildSetDeviceParameterAction({ origin, paramId, value, baseline }),
        };
    }
    return { present: baseline.present, effectiveChange: false };
}

function isPartialLegacySet(forceWriteAllKeys: boolean | undefined, presentCount: number, totalCount: number): boolean {
    return Boolean(forceWriteAllKeys) && presentCount > 0 && presentCount < totalCount;
}

export function planCommitActions(input: {
    liveDevice: Device;
    origin: ParamOrigin;
    takenHeld: ReadonlyMap<string, HeldPreview>;
    candidateValues: ReadonlyMap<string, number>;
    validateBeforeCommit?: (parameterValues: Readonly<Record<string, number>>) => boolean;
    forceWriteAllKeys?: boolean;
}): CommitPlan {
    const { liveDevice, origin, takenHeld, candidateValues, validateBeforeCommit, forceWriteAllKeys } = input;
    if (!areHeldEntriesCurrent(takenHeld, liveDevice)) {
        return { status: 'invalid' };
    }
    const mergedValues = Object.assign({}, liveDevice.parameterValues);
    let anyEffectiveChange = false;
    let presentCount = 0;
    const actions: SetDeviceParameterAction[] = [];

    for (const [paramId, value] of candidateValues.entries()) {
        mergedValues[paramId] = value;
        const result = evaluateCandidateWrite({
            origin,
            liveDevice,
            paramId,
            value,
            forceWriteAllKeys: forceWriteAllKeys === true,
        });
        presentCount += result.present ? 1 : 0;
        anyEffectiveChange ||= result.effectiveChange;
        if (result.action) {
            actions.push(result.action);
        }
    }

    if (!anyEffectiveChange && !isPartialLegacySet(forceWriteAllKeys, presentCount, candidateValues.size)) {
        return { status: 'noop' };
    }
    if (validateBeforeCommit && !validateBeforeCommit(mergedValues)) {
        return { status: 'invalid' };
    }
    return { status: 'ready', actions };
}
