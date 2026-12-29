import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerDescribeResult, type HandlerValidationContext } from '#/utils/handlerContract';

import { type MidiFxDevice } from '../../models/Track';
import { updateMidiFxParam } from '../../useCases/device/updateMidiFxParam';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { findTargetMidiFx, isStringArray, matchesExpectedMidiFxIds, readMidiFxTargetTrack } from './midiFxGuards';

type UpdateMidiFxParamAction = Extract<AppAction, { type: 'updateMidiFxParam' }>;

function hasParamGuards(action: UpdateMidiFxParamAction): boolean {
    return (
        action.payload.expectedValue !== undefined ||
        action.payload.expectedValuePresent !== undefined ||
        action.payload.expectedMidiFxIds !== undefined
    );
}

function paramGuardsMatch(action: UpdateMidiFxParamAction, context?: HandlerValidationContext): boolean {
    const track = readMidiFxTargetTrack(action.payload.trackId, context);
    const fx = findTargetMidiFx(track, action.payload.fxId);
    if (!track || !fx) {
        return false;
    }
    if (!matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds)) {
        return false;
    }
    const valuePresent = Object.hasOwn(fx.parameterValues, action.payload.paramId);
    if (action.payload.expectedValuePresent !== undefined && action.payload.expectedValuePresent !== valuePresent) {
        return false;
    }
    if (action.payload.expectedValue !== undefined) {
        return valuePresent && Object.is(fx.parameterValues[action.payload.paramId], action.payload.expectedValue);
    }
    return true;
}

function hasValidParamGuards(
    payload: {
        expectedValue?: unknown;
        expectedValuePresent?: unknown;
        expectedMidiFxIds?: unknown;
    },
    expectedHeldValue: number,
    expectedPresence: boolean
): boolean {
    if (typeof payload.expectedValuePresent !== 'boolean' || payload.expectedValuePresent !== expectedPresence) {
        return false;
    }
    if (payload.expectedValuePresent) {
        if (!Number.isFinite(payload.expectedValue) || !Object.is(payload.expectedValue, expectedHeldValue)) {
            return false;
        }
    } else if (payload.expectedValue !== undefined) {
        return false;
    }
    return payload.expectedMidiFxIds === undefined || isStringArray(payload.expectedMidiFxIds);
}

function validateParamInverse(action: UpdateMidiFxParamAction, inverseAction: AppAction | null): boolean {
    if (
        !inverseAction ||
        inverseAction.type !== 'updateMidiFxParam' ||
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== action.payload.fxId ||
        inverseAction.payload.paramId !== action.payload.paramId ||
        !Number.isFinite(inverseAction.payload.value)
    ) {
        return false;
    }
    if (inverseAction.payload.deleteParameter === true) {
        if (!Object.is(inverseAction.payload.value, action.payload.value)) {
            return false;
        }
    } else if (Object.is(inverseAction.payload.value, action.payload.value)) {
        return false;
    }
    return hasValidParamGuards(inverseAction.payload, action.payload.value, true);
}

function validateParamRedo(
    action: UpdateMidiFxParamAction,
    redoAction: AppAction | undefined,
    inverseAction: AppAction | null
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (
        inverseAction?.type !== 'updateMidiFxParam' ||
        redoAction.type !== 'updateMidiFxParam' ||
        redoAction.payload.trackId !== action.payload.trackId ||
        redoAction.payload.fxId !== action.payload.fxId ||
        redoAction.payload.paramId !== action.payload.paramId ||
        !Object.is(redoAction.payload.value, action.payload.value) ||
        redoAction.payload.deleteParameter === true
    ) {
        return false;
    }
    return hasValidParamGuards(
        redoAction.payload,
        inverseAction.payload.value,
        inverseAction.payload.deleteParameter !== true
    );
}

function validateDeleteParamForward(action: UpdateMidiFxParamAction): boolean {
    return hasValidParamGuards(action.payload, action.payload.value, true);
}

function validateDeleteParamInverse(
    action: UpdateMidiFxParamAction,
    inverseAction: AppAction | null
): boolean {
    if (
        inverseAction === null ||
        inverseAction.type !== 'updateMidiFxParam' ||
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== action.payload.fxId ||
        inverseAction.payload.paramId !== action.payload.paramId ||
        inverseAction.payload.deleteParameter === true ||
        !Object.is(inverseAction.payload.value, action.payload.value)
    ) {
        return false;
    }
    return hasValidParamGuards(inverseAction.payload, action.payload.value, false);
}

function validateDeleteParamRedo(
    action: UpdateMidiFxParamAction,
    redoAction: AppAction | undefined
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (
        redoAction.type !== 'updateMidiFxParam' ||
        redoAction.payload.trackId !== action.payload.trackId ||
        redoAction.payload.fxId !== action.payload.fxId ||
        redoAction.payload.paramId !== action.payload.paramId ||
        redoAction.payload.deleteParameter !== true ||
        !Object.is(redoAction.payload.value, action.payload.value)
    ) {
        return false;
    }
    return hasValidParamGuards(redoAction.payload, action.payload.value, true);
}

function describeDeleteParameter(
    action: UpdateMidiFxParamAction,
    label: string,
    fxId: string,
    previousValue: number | undefined
): HandlerDescribeResult {
    if (previousValue === undefined) {
        return { label, inverseAction: null };
    }
    return {
        label,
        inverseAction: {
            type: 'updateMidiFxParam',
            payload: {
                trackId: action.payload.trackId,
                fxId,
                paramId: action.payload.paramId,
                value: previousValue,
                expectedValuePresent: false,
            },
        },
        redoAction: {
            type: 'updateMidiFxParam',
            payload: {
                trackId: action.payload.trackId,
                fxId,
                paramId: action.payload.paramId,
                value: action.payload.value,
                deleteParameter: true,
                expectedValue: previousValue,
                expectedValuePresent: true,
            },
        },
    };
}

function describeExistingParameter(
    action: UpdateMidiFxParamAction,
    label: string,
    fxId: string,
    previousValue: number | undefined
): HandlerDescribeResult {
    if (previousValue === undefined) {
        return { label, inverseAction: null };
    }
    return {
        label,
        inverseAction: {
            type: 'updateMidiFxParam',
            payload: {
                trackId: action.payload.trackId,
                fxId,
                paramId: action.payload.paramId,
                value: previousValue,
                expectedValue: action.payload.value,
                expectedValuePresent: true,
            },
        },
        redoAction: {
            type: 'updateMidiFxParam',
            payload: {
                trackId: action.payload.trackId,
                fxId,
                paramId: action.payload.paramId,
                value: action.payload.value,
                expectedValue: previousValue,
                expectedValuePresent: true,
            },
        },
    };
}

function describeNewParameter(action: UpdateMidiFxParamAction, label: string, fxId: string): HandlerDescribeResult {
    return {
        label,
        inverseAction: {
            type: 'updateMidiFxParam',
            payload: {
                trackId: action.payload.trackId,
                fxId,
                paramId: action.payload.paramId,
                value: action.payload.value,
                deleteParameter: true,
                expectedValue: action.payload.value,
                expectedValuePresent: true,
            },
        },
        redoAction: {
            type: 'updateMidiFxParam',
            payload: {
                trackId: action.payload.trackId,
                fxId,
                paramId: action.payload.paramId,
                value: action.payload.value,
                expectedValuePresent: false,
            },
        },
    };
}

function resolvePreviousParamState(
    action: UpdateMidiFxParamAction,
    fx: MidiFxDevice | undefined
): { present: boolean | undefined; value: number | undefined } {
    let present = action.payload.expectedValuePresent;
    if (present === undefined && fx) {
        present = Object.hasOwn(fx.parameterValues, action.payload.paramId);
    }
    let value = action.payload.expectedValue;
    if (value === undefined && fx) {
        value = fx.parameterValues[action.payload.paramId];
    }
    return { present, value };
}

export const handleUpdateMidiFxParam = createHandler<'updateMidiFxParam'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedValuePresent !== undefined &&
        (!action.payload.expectedValuePresent || action.payload.expectedValue !== undefined),
    validate: (action, context) =>
        typeof action.payload.fxId === 'string' &&
        action.payload.fxId.length > 0 &&
        typeof action.payload.paramId === 'string' &&
        action.payload.paramId.length > 0 &&
        Number.isFinite(action.payload.value) &&
        paramGuardsMatch(action, context),
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'updateMidiFxParam' ||
            typeof action.payload.fxId !== 'string' ||
            action.payload.fxId.length === 0 ||
            typeof action.payload.paramId !== 'string' ||
            action.payload.paramId.length === 0 ||
            !Number.isFinite(action.payload.value)
        ) {
            return false;
        }
        if (action.payload.deleteParameter === true) {
            return (
                validateDeleteParamForward(action) &&
                validateDeleteParamInverse(action, inverseAction) &&
                validateDeleteParamRedo(action, redoAction)
            );
        }
        if (!validateParamInverse(action, inverseAction)) {
            return false;
        }
        return validateParamRedo(action, redoAction, inverseAction);
    },
    isNoop: (action) => {
        if (hasParamGuards(action) && !paramGuardsMatch(action)) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId);
        const fx = findTargetMidiFx(track, action.payload.fxId);
        if (!fx) {
            return true;
        }
        if (action.payload.deleteParameter) {
            return !Object.hasOwn(fx.parameterValues, action.payload.paramId);
        }
        return Object.is(fx.parameterValues[action.payload.paramId], action.payload.value);
    },
    describe: (action, context) => {
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        const fx = findTargetMidiFx(track, action.payload.fxId);
        const label = `Set ${fx?.name ?? 'MIDI FX'} ${action.payload.paramId}`;
        const previous = resolvePreviousParamState(action, fx);
        if (previous.present === undefined) {
            return { label, inverseAction: null };
        }
        const fxId = fx?.id ?? action.payload.fxId;
        if (action.payload.deleteParameter) {
            return describeDeleteParameter(action, label, fxId, previous.present ? previous.value : undefined);
        }
        if (previous.present) {
            return describeExistingParameter(action, label, fxId, previous.value);
        }
        return describeNewParameter(action, label, fxId);
    },
    execute: (action) => {
        if (hasParamGuards(action) && !paramGuardsMatch(action)) {
            return { status: 'conflict' };
        }
        if (!Number.isFinite(action.payload.value)) {
            return { status: 'no-write' };
        }
        const written = updateMidiFxParam({
            trackId: action.payload.trackId,
            fxId: action.payload.fxId,
            paramId: action.payload.paramId,
            value: action.payload.value,
            deleteParameter: action.payload.deleteParameter,
        });
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
