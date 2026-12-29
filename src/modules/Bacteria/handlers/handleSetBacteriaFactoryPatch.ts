import {
    applyDevicePatchState,
    captureDevicePatchCommitValidation,
    matchesDevicePatchState,
} from '#/modules/Arrangement/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { projectTransitionEpoch } from '#/modules/Project/stores';
import { createHandler } from '#/utils/createHandler';
import { type HandlerExecutionResult, type HandlerValidationContext } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { type BacteriaFactoryPatchAction, type BacteriaFactoryPatchSnapshot } from '../events/bacteriaAppActions';
import { BACTERIA_DEVICE_STATE_VERSION } from '../models/BacteriaModAssignmentsState';
import { isSupportedBacteriaDeviceState } from '../models/isSupportedBacteriaDeviceState';
import { resolveBacteriaFactoryPatchDeviceStateDataKeys } from '../models/BacteriaFactoryPatchDeviceState';
import { bacteriaFactoryPatchPublication } from '../useCases/bacteriaParamBridge/bacteriaFactoryPatchPublication';
import { readBacteriaFactoryPatchTarget } from '../useCases/bacteriaParamBridge/readBacteriaFactoryPatchTarget';
import { reconcileBacteriaFactoryPatch } from '../useCases/bacteriaParamBridge/reconcileBacteriaFactoryPatch';

import {
    invertBacteriaFactoryPatch,
    isBacteriaFactoryPatchSessionEntry,
    validBacteriaFactoryPatchCapture,
} from './bacteriaFactoryPatchActionValidation';

type Payload = BacteriaFactoryPatchAction['payload'];
type Admission = NonNullable<ReturnType<typeof captureDevicePatchCommitValidation>>;
type MatchedTarget = NonNullable<ReturnType<typeof readBacteriaFactoryPatchTarget>>;
const admissions = new WeakMap<BacteriaFactoryPatchAction, Admission>();

function readMatchingTarget(
    payload: Payload,
    expected: BacteriaFactoryPatchSnapshot,
    context?: HandlerValidationContext
): MatchedTarget | null {
    if (
        !isSupportedBacteriaDeviceState(payload.before.deviceState) ||
        !isSupportedBacteriaDeviceState(payload.after.deviceState)
    ) {
        return null;
    }
    const target = readBacteriaFactoryPatchTarget(
        payload.deviceId,
        Object.keys(expected.parameterValues),
        payload.trackId,
        context
    );
    if (!target || !isSupportedBacteriaDeviceState(target.state.deviceState)) {
        return null;
    }
    if (!valuesEqual(target.deviceIds, payload.deviceIds)) {
        return null;
    }
    if (
        !matchesDevicePatchState(
            target.state.deviceState,
            expected.deviceState,
            resolveBacteriaFactoryPatchDeviceStateDataKeys(payload.deviceStateDataKeys)
        ) ||
        !valuesEqual(target.state.parameterValues, expected.parameterValues)
    ) {
        return null;
    }
    return target;
}

function targetMatches(
    payload: Payload,
    expected: BacteriaFactoryPatchSnapshot,
    context?: HandlerValidationContext
): boolean {
    return readMatchingTarget(payload, expected, context) !== null;
}

type FactoryPatchTransition = {
    expected: MatchedTarget['state'];
    next: MatchedTarget['state'];
};

function planTransition(payload: Payload, target: MatchedTarget): FactoryPatchTransition {
    return {
        expected: target.state,
        next: {
            deviceState: payload.after.deviceState,
            parameterValues: payload.after.parameterValues,
        },
    };
}

function admit(action: BacteriaFactoryPatchAction, context?: HandlerValidationContext): boolean {
    admissions.delete(action);
    if (context?.executionMode === 'isolated-preview') {
        return true;
    }
    const { trackId, deviceId, before } = action.payload;
    const authority = captureDevicePatchCommitValidation({
        trackId,
        deviceId,
        parameterIds: Object.keys(before.parameterValues),
        requireCurrentProjection: true,
        supportedDeviceStateVersion: BACTERIA_DEVICE_STATE_VERSION,
        deviceStateDataKeys: resolveBacteriaFactoryPatchDeviceStateDataKeys(action.payload.deviceStateDataKeys),
    });
    if (!authority) {
        return false;
    }
    admissions.set(action, authority);
    return true;
}

function createReconcile(payload: Payload): () => void {
    const identity = captureProjectIdentity();
    const authority = projectTransitionEpoch.captureEditAuthority();
    return () => {
        try {
            if (
                authority.isCurrent() &&
                captureProjectIdentity() === identity &&
                targetMatches(payload, payload.after)
            ) {
                reconcileBacteriaFactoryPatch(payload);
            }
        } finally {
            bacteriaFactoryPatchPublication.release(payload);
        }
    };
}

function writeFactoryPatch(
    payload: Payload,
    proof: ReturnType<Admission['start']> | undefined
): HandlerExecutionResult {
    const { deviceId, before } = payload;
    let transferred = false;
    try {
        if (proof) {
            bacteriaFactoryPatchPublication.hold(payload);
        }
        const target = readMatchingTarget(payload, before);
        if (!target) {
            return { status: 'conflict' };
        }
        const transition = planTransition(payload, target);
        if (
            !applyDevicePatchState({
                deviceId,
                ...transition,
                deviceStateDataKeys: resolveBacteriaFactoryPatchDeviceStateDataKeys(payload.deviceStateDataKeys),
            })
        ) {
            return { status: 'conflict' };
        }
        if (proof && !proof.captureWrittenState(transition.next)) {
            return { status: 'conflict' };
        }
        const reconcile = createReconcile(payload);
        transferred = true;
        return {
            status: 'written',
            commitValidation: proof?.validation,
            afterCommit: reconcile,
            afterAmbiguousCommit: reconcile,
        };
    } finally {
        if (!transferred) {
            bacteriaFactoryPatchPublication.release(payload);
            proof?.validation.release();
        }
    }
}

export const handleSetBacteriaFactoryPatch = createHandler<'setBacteriaFactoryPatch'>({
    validate: (action, context) =>
        validBacteriaFactoryPatchCapture(action.payload) &&
        targetMatches(action.payload, action.payload.before, context) &&
        admit(action, context),
    prepareAbort:
        ({ payload }) =>
        () =>
            bacteriaFactoryPatchPublication.release(payload),
    execute: (action, context) => {
        const admission = admissions.get(action);
        admissions.delete(action);
        if (
            !validBacteriaFactoryPatchCapture(action.payload) ||
            !targetMatches(action.payload, action.payload.before)
        ) {
            return { status: 'conflict' };
        }
        if (context?.executionMode === 'isolated-preview') {
            return writeFactoryPatch(action.payload, undefined);
        }
        const proof = admission?.start();
        if (!proof) {
            return { status: 'conflict' };
        }
        return writeFactoryPatch(action.payload, proof);
    },
    describe: (action, context) => {
        // Single-action replay invokes describe before execute without validate.
        if (validBacteriaFactoryPatchCapture(action.payload)) {
            admit(action, context);
        }
        return {
            label: action.payload.label,
            inverseAction: invertBacteriaFactoryPatch(action),
            redoAction: action,
        };
    },
    isNoop: (action) => {
        const { before, after } = action.payload;
        return (
            validBacteriaFactoryPatchCapture(action.payload) &&
            valuesEqual(before.deviceState, after.deviceState) &&
            valuesEqual(before.parameterValues, after.parameterValues) &&
            targetMatches(action.payload, before)
        );
    },
    validateSessionActionArguments: validBacteriaFactoryPatchCapture,
    validateSessionEntry: isBacteriaFactoryPatchSessionEntry,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    canReportConflict: true,
    undoable: true,
});
