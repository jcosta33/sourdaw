import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { bypassMidiFx } from '../../useCases/device/bypassMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isStringArray, matchesExpectedMidiFxIds, readMidiFxTargetTrack } from './midiFxGuards';

type BypassMidiFxAction = Extract<AppAction, { type: 'bypassMidiFx' }>;

function hasBypassGuards(action: BypassMidiFxAction): boolean {
    return action.payload.expectedBypassed !== undefined || action.payload.expectedMidiFxIds !== undefined;
}

function bypassGuardsMatch(action: BypassMidiFxAction, context?: HandlerValidationContext): boolean {
    const track = readMidiFxTargetTrack(action.payload.trackId, context);
    const fx =
        track?.kind === 'midi' ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId) : undefined;
    return (
        track !== null &&
        track.kind === 'midi' &&
        fx !== undefined &&
        matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds) &&
        (action.payload.expectedBypassed === undefined || fx.bypassed === action.payload.expectedBypassed)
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
            typeof action.payload.bypassed !== 'boolean' ||
            inverseAction?.type !== 'bypassMidiFx' ||
            inverseAction.payload.trackId !== action.payload.trackId ||
            inverseAction.payload.fxId !== action.payload.fxId ||
            typeof inverseAction.payload.bypassed !== 'boolean' ||
            inverseAction.payload.bypassed === action.payload.bypassed
        ) {
            return false;
        }
        if (
            inverseAction.payload.expectedBypassed !== undefined &&
            inverseAction.payload.expectedBypassed !== action.payload.bypassed
        ) {
            return false;
        }
        if (
            inverseAction.payload.expectedMidiFxIds !== undefined &&
            !isStringArray(inverseAction.payload.expectedMidiFxIds)
        ) {
            return false;
        }
        if (redoAction !== undefined) {
            if (
                redoAction.type !== 'bypassMidiFx' ||
                redoAction.payload.trackId !== action.payload.trackId ||
                redoAction.payload.fxId !== action.payload.fxId ||
                redoAction.payload.bypassed !== action.payload.bypassed
            ) {
                return false;
            }
            if (
                redoAction.payload.expectedBypassed !== undefined &&
                redoAction.payload.expectedBypassed !== inverseAction.payload.bypassed
            ) {
                return false;
            }
            if (
                redoAction.payload.expectedMidiFxIds !== undefined &&
                !isStringArray(redoAction.payload.expectedMidiFxIds)
            ) {
                return false;
            }
        }
        return true;
    },
    isNoop: (action) => {
        if (hasBypassGuards(action) && !bypassGuardsMatch(action)) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId);
        const fx =
            track?.kind === 'midi'
                ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId)
                : undefined;
        return !fx || fx.bypassed === action.payload.bypassed;
    },
    describe: (action, context) => {
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        const prev =
            track?.kind === 'midi'
                ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId)
                : undefined;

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
