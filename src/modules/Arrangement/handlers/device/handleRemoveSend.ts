import { createHandler } from '#/utils/createHandler';

import { removeSend } from '../../useCases/device/sendManagement/removeSend';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { readPlannedDisplayTrack } from '../track/readPlannedDisplayTrack';

export const handleRemoveSend = createHandler<'removeSend'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedLevel !== undefined && action.payload.expectedPreFader !== undefined,
    validate: (action, context) => {
        const existing = getPlannedTrackState(context, action.payload.trackId)?.sends.find(
            (send) => send.busId === action.payload.busId
        );
        return (
            (action.payload.expectedLevel === undefined || existing?.level === action.payload.expectedLevel) &&
            (action.payload.expectedPreFader === undefined || existing?.preFader === action.payload.expectedPreFader)
        );
    },
    execute: (alpha) => {
        const existing = getTrackStoreState()
            ?.tracks.find((track) => track.id === alpha.payload.trackId)
            ?.sends.find((send) => send.busId === alpha.payload.busId);
        if (
            (alpha.payload.expectedLevel !== undefined && existing?.level !== alpha.payload.expectedLevel) ||
            (alpha.payload.expectedPreFader !== undefined && existing?.preFader !== alpha.payload.expectedPreFader)
        ) {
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
