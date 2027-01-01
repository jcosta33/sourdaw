import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { removeSend } from '../../useCases/device/sendManagement/removeSend';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { readPlannedDisplayTrack } from '../track/readPlannedDisplayTrack';

import { isRemoveSendSessionEntry } from './isRemoveSendSessionEntry';

type RemoveSendAction = Extract<AppAction, { type: 'removeSend' }>;

function hasCompleteSendExpectation(payload: RemoveSendAction['payload']): boolean {
    return payload.expectedLevel !== undefined && payload.expectedPreFader !== undefined;
}

function matchesExpectedSend(
    payload: RemoveSendAction['payload'],
    existing: { level: number; preFader: boolean } | undefined
): boolean {
    return (
        (payload.expectedLevel === undefined || existing?.level === payload.expectedLevel) &&
        (payload.expectedPreFader === undefined || existing?.preFader === payload.expectedPreFader)
    );
}

export const handleRemoveSend = createHandler<'removeSend'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => hasCompleteSendExpectation(action.payload),
    validate: (action, context) => {
        const existing = getPlannedTrackState(context, action.payload.trackId)?.sends.find(
            (send) => send.busId === action.payload.busId
        );
        return matchesExpectedSend(action.payload, existing);
    },
    validateSessionEntry: isRemoveSendSessionEntry,
    execute: (alpha, context) => {
        if (context?.replaysRecordedHistory === true && !hasCompleteSendExpectation(alpha.payload)) {
            return { status: 'conflict' };
        }
        const existing = getTrackStoreState()
            ?.tracks.find((track) => track.id === alpha.payload.trackId)
            ?.sends.find((send) => send.busId === alpha.payload.busId);
        if (!matchesExpectedSend(alpha.payload, existing)) {
            return { status: 'conflict' };
        }
        const runtimeEffect = removeSend(alpha.payload.trackId, alpha.payload.busId, {
            deferRuntimeEffect: true,
        });
        if (!runtimeEffect) {
            return { status: 'conflict' };
        }
        return {
            status: 'written',
            afterCommit: runtimeEffect.afterCommit,
            afterAmbiguousCommit: runtimeEffect.afterAmbiguousCommit,
        };
    },
    describe: (alpha, context) => {
        const track = readPlannedDisplayTrack(alpha.payload.trackId, context);
        const existing = track?.sends.find((state) => state.busId === alpha.payload.busId);
        if (!existing) {
            return { label: 'Remove send', inverseAction: null };
        }
        return {
            label: 'Remove send',
            inverseAction: {
                type: 'addSend',
                payload: {
                    trackId: alpha.payload.trackId,
                    busId: alpha.payload.busId,
                    level: existing.level,
                    preFader: existing.preFader,
                    expectedAbsent: true,
                },
            },
            redoAction: {
                type: 'removeSend',
                payload: {
                    trackId: alpha.payload.trackId,
                    busId: alpha.payload.busId,
                    expectedLevel: existing.level,
                    expectedPreFader: existing.preFader,
                },
            },
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
