import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { removeSend } from '../../useCases/device/sendManagement/removeSend';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

function resolveTrackForDescribe(context: HandlerValidationContext | undefined, trackId: string) {
    if (context) {
        return getPlannedTrackState(context, trackId);
    }
    return getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
}

export const handleRemoveSend = createHandler<'removeSend'>({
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
        const track = resolveTrackForDescribe(context, alpha.payload.trackId);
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
        };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
