import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { removeMidiFx } from '../../useCases/device/removeMidiFx';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import {
    isSameMidiFxSnapshot,
    isStringArray,
    isValidMidiFxSnapshot,
    matchesExpectedMidiFxIds,
    readMidiFxTargetTrack,
} from './midiFxGuards';

type RemoveMidiFxAction = Extract<AppAction, { type: 'removeMidiFx' }>;

function hasRemoveGuards(action: RemoveMidiFxAction): boolean {
    return action.payload.expectedMidiFxIds !== undefined || action.payload.expectedFx !== undefined;
}

function removeGuardsMatch(action: RemoveMidiFxAction, context?: HandlerValidationContext): boolean {
    const track = readMidiFxTargetTrack(action.payload.trackId, context);
    const fx =
        track?.kind === 'midi' ? track.midiFx?.find((candidate) => candidate.id === action.payload.fxId) : undefined;
    return (
        track !== null &&
        track.kind === 'midi' &&
        fx !== undefined &&
        matchesExpectedMidiFxIds(track, action.payload.expectedMidiFxIds) &&
        (action.payload.expectedFx === undefined || isSameMidiFxSnapshot(fx, action.payload.expectedFx))
    );
}

export const handleRemoveMidiFx = createHandler<'removeMidiFx'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedMidiFxIds !== undefined && action.payload.expectedFx !== undefined,
    validate: (action, context) => {
        if (typeof action.payload.fxId !== 'string' || action.payload.fxId.length === 0) {
            return false;
        }
        if (hasRemoveGuards(action)) {
            return removeGuardsMatch(action, context);
        }
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        return track !== null && (track.kind === 'midi' || track.kind === 'vca');
    },
    validateSessionEntry: ({ action, inverseAction, redoAction }) => {
        if (
            action.type !== 'removeMidiFx' ||
            typeof action.payload.fxId !== 'string' ||
            action.payload.fxId.length === 0 ||
            inverseAction?.type !== 'addMidiFx' ||
            inverseAction.payload.trackId !== action.payload.trackId ||
            inverseAction.payload.fxId !== action.payload.fxId ||
            inverseAction.payload.restore === undefined ||
            !isValidMidiFxSnapshot(inverseAction.payload.restore.fx) ||
            inverseAction.payload.restore.fx.id !== action.payload.fxId ||
            inverseAction.payload.fxType !== inverseAction.payload.restore.fx.type ||
            !Number.isSafeInteger(inverseAction.payload.restore.atIndex) ||
            inverseAction.payload.restore.atIndex < 0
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
                redoAction.type !== 'removeMidiFx' ||
                redoAction.payload.trackId !== action.payload.trackId ||
                redoAction.payload.fxId !== action.payload.fxId
            ) {
                return false;
            }
            if (
                redoAction.payload.expectedMidiFxIds !== undefined &&
                !isStringArray(redoAction.payload.expectedMidiFxIds)
            ) {
                return false;
            }
            if (
                redoAction.payload.expectedFx !== undefined &&
                !isSameMidiFxSnapshot(redoAction.payload.expectedFx, inverseAction.payload.restore.fx)
            ) {
                return false;
            }
        }
        return true;
    },
    isNoop: (action) => {
        if (hasRemoveGuards(action) && !removeGuardsMatch(action)) {
            return false;
        }
        const track = readMidiFxTargetTrack(action.payload.trackId);
        return !track || !track.midiFx?.some((fx) => fx.id === action.payload.fxId);
    },
    describe: (action, context) => {
        const track = readMidiFxTargetTrack(action.payload.trackId, context);
        const fxList = track?.midiFx ?? [];
        const atIndex = fxList.findIndex((fx) => fx.id === action.payload.fxId);
        const fx = atIndex >= 0 ? fxList[atIndex] : undefined;

        const label = fx ? `Remove ${fx.name}` : 'Remove MIDI FX';
        if (!fx || track?.kind !== 'midi') {
            return { label, inverseAction: null };
        }
        const beforeIds = fxList.map((candidate) => candidate.id);
        const afterIds = fxList.filter((candidate) => candidate.id !== fx.id).map((candidate) => candidate.id);
        return {
            label,
            inverseAction: {
                type: 'addMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxType: fx.type,
                    name: fx.name,
                    fxId: fx.id,
                    expectedMidiFxIds: afterIds,
                    restore: {
                        fx: structuredClone(fx),
                        atIndex,
                    },
                },
            },
            redoAction: {
                type: 'removeMidiFx',
                payload: {
                    trackId: action.payload.trackId,
                    fxId: fx.id,
                    expectedMidiFxIds: beforeIds,
                    expectedFx: structuredClone(fx),
                },
            },
        };
    },
    execute: (action) => {
        if (hasRemoveGuards(action) && !removeGuardsMatch(action)) {
            return { status: 'conflict' };
        }
        const written = removeMidiFx(action.payload.trackId, action.payload.fxId);
        return toHandlerExecutionResult(written);
    },
    undoable: true,
});
