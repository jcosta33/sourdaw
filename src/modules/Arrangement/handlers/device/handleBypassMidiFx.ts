import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { bypassMidiFx } from '../../useCases/device/bypassMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { findTargetMidiFx, isStringArray, matchesExpectedMidiFxIds, readMidiFxTargetTrack } from './midiFxGuards';

type BypassMidiFxAction = Extract<AppAction, { type: 'bypassMidiFx' }>;

function hasBypassGuards(action: BypassMidiFxAction): boolean {
    return action.payload.expectedBypassed !== undefined || action.payload.expectedMidiFxIds !== undefined;
}

function bypassGuardsMatch(action: BypassMidiFxAction, context?: HandlerValidationContext): boolean {
    const track = readMidiFxTargetTrack(action.payload.trackId, context);
    const fx = findTargetMidiFx(track, action.payload.fxId);
    return (
        track !== null &&
        fx !== undefined &&
        matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds) &&
        (action.payload.expectedBypassed === undefined || fx.bypassed === action.payload.expectedBypassed)
    );
}

function validateBypassGuards(expectedBypassed: unknown, expectedMidiFxIds: unknown, expectedValue: boolean): boolean {
    if (expectedBypassed !== undefined && expectedBypassed !== expectedValue) {
        return false;
    }
    return expectedMidiFxIds === undefined || isStringArray(expectedMidiFxIds);
}

function validateBypassInverse(action: BypassMidiFxAction, inverseAction: AppAction | null): boolean {
    if (
        !inverseAction ||
        inverseAction.type !== 'bypassMidiFx' ||
        inverseAction.payload.trackId !== action.payload.trackId ||
        inverseAction.payload.fxId !== action.payload.fxId ||
        typeof inverseAction.payload.bypassed !== 'boolean' ||
        inverseAction.payload.bypassed === action.payload.bypassed
    ) {
        return false;
    }
    return validateBypassGuards(
        inverseAction.payload.expectedBypassed,
        inverseAction.payload.expectedMidiFxIds,
        action.payload.bypassed
    );
}

function validateBypassRedo(
    action: BypassMidiFxAction,
    redoAction: AppAction | undefined,
    inverseBypassed: boolean
): boolean {
    if (redoAction === undefined) {
        return true;
    }
    if (
        redoAction.type !== 'bypassMidiFx' ||
        redoAction.payload.trackId !== action.payload.trackId ||
        redoAction.payload.fxId !== action.payload.fxId ||
        redoAction.payload.bypassed !== action.payload.bypassed
    ) {
        return false;
    }
    return validateBypassGuards(
        redoAction.payload.expectedBypassed,
        redoAction.payload.expectedMidiFxIds,
        inverseBypassed
    );
}

export const handleBypassMidiFx = createHandler<'bypassMidiFx'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => typeof action.payload.expectedBypassed === 'boolean',
    validate: (action, context) =>
        typeof action.payload.fxId === 'string' &&
        action.payload.fxId.length > 0 &&
        typeof action.payload.bypassed === 'boolean' &&
        bypassGuardsMatch(action, context),
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'bypassMidiFx' ||
            typeof action.payload.fxId !== 'string' ||
            action.payload.fxId.length === 0 ||
            typeof action.payload.bypassed !== 'boolean'
        ) {
            return false;
        }
        if (!validateBypassInverse(action, inverseAction)) {
            return false;
        }
        return validateBypassRedo(action, redoAction, !action.payload.bypassed);
    },
    isNoop: (action) => {
        if (hasBypassGuards(action) && !bypassGuardsMatch(action)) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId);
        const fx = findTargetMidiFx(track, action.payload.fxId);
        return !fx || fx.bypassed === action.payload.bypassed;
    },
    describe: (action, context) => {
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        const prev = findTargetMidiFx(track, action.payload.fxId);

        const label = action.payload.bypassed ? 'Bypass MIDI FX' : 'Enable MIDI FX';
        const previousBypassed = action.payload.expectedBypassed ?? prev?.bypassed;
        if (previousBypassed === undefined) {
            return { label, inverseAction: null };
        }
        const fxId = prev?.id ?? action.payload.fxId;
        return {
            label,
            inverseAction: {
                type: 'bypassMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxId,
                    bypassed: previousBypassed,
                    expectedBypassed: action.payload.bypassed,
                },
            },
            redoAction: {
                type: 'bypassMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxId,
                    bypassed: action.payload.bypassed,
                    expectedBypassed: previousBypassed,
                },
            },
        };
    },
    execute: (action) => {
        if (hasBypassGuards(action) && !bypassGuardsMatch(action)) {
            return { status: 'conflict' };
        }
        const written = bypassMidiFx(action.payload.trackId, action.payload.fxId, action.payload.bypassed);
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
