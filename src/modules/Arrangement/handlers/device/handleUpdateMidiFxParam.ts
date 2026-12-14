import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { updateMidiFxParam } from '../../useCases/device/updateMidiFxParam';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isStringArray, matchesExpectedMidiFxIds, readMidiFxTargetTrack } from './midiFxGuards';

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
    const fx =
        track?.kind === 'midi' ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId) : undefined;
    if (!track || track.kind !== 'midi' || !fx) {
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
            !Number.isFinite(action.payload.value) ||
            action.payload.deleteParameter === true ||
            inverseAction?.type !== 'updateMidiFxParam' ||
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
        if (
            (inverseAction.payload.expectedValue !== undefined &&
                !Number.isFinite(inverseAction.payload.expectedValue)) ||
            (inverseAction.payload.expectedValuePresent !== undefined &&
                typeof inverseAction.payload.expectedValuePresent !== 'boolean') ||
            (inverseAction.payload.expectedMidiFxIds !== undefined &&
                !isStringArray(inverseAction.payload.expectedMidiFxIds))
        ) {
            return false;
        }
        if (redoAction !== undefined) {
            if (
                redoAction.type !== 'updateMidiFxParam' ||
                redoAction.payload.trackId !== action.payload.trackId ||
                redoAction.payload.fxId !== action.payload.fxId ||
                redoAction.payload.paramId !== action.payload.paramId ||
                !Object.is(redoAction.payload.value, action.payload.value) ||
                redoAction.payload.deleteParameter === true ||
                (redoAction.payload.expectedValue !== undefined &&
                    !Number.isFinite(redoAction.payload.expectedValue)) ||
                (redoAction.payload.expectedValuePresent !== undefined &&
                    typeof redoAction.payload.expectedValuePresent !== 'boolean') ||
                (redoAction.payload.expectedMidiFxIds !== undefined &&
                    !isStringArray(redoAction.payload.expectedMidiFxIds))
            ) {
                return false;
            }
        }
        return true;
    },
    isNoop: (action) => {
        if (hasParamGuards(action) && !paramGuardsMatch(action)) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId);
        const fx =
            track?.kind === 'midi'
                ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId)
                : undefined;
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
        const fx =
            track?.kind === 'midi'
                ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId)
                : undefined;
        const label = `Set ${fx?.name ?? 'MIDI FX'} ${action.payload.paramId}`;

        const previousValuePresent =
            action.payload.expectedValuePresent ??
            (fx ? Object.hasOwn(fx.parameterValues, action.payload.paramId) : undefined);
        const previousValue =
            action.payload.expectedValue ?? (fx ? fx.parameterValues[action.payload.paramId] : undefined);
        if (previousValuePresent === undefined) {
            return { label, inverseAction: null };
        }
        const fxId = fx?.id ?? action.payload.fxId;
        if (action.payload.deleteParameter) {
            if (!previousValuePresent || previousValue === undefined) {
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
        if (previousValuePresent) {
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
    },
    execute: (action) => {
        if (hasParamGuards(action) && !paramGuardsMatch(action)) {
            return { status: 'conflict' };
        }
        const written = updateMidiFxParam(
            action.payload.trackId,
            action.payload.fxId,
            action.payload.paramId,
            action.payload.value,
            { deleteParameter: action.payload.deleteParameter }
        );
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
