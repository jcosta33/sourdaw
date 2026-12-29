import {
    assessLevelResolution,
    type LevelAssessment,
    type LevelResolution,
    REFUSED_BY_GUARD,
    resolveSendLevelFields,
    SEND_LEVEL_LAW,
} from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { setSend } from '../../useCases/device/sendManagement/setSend';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { readPlannedDisplayTrack } from '../track/readPlannedDisplayTrack';

import { isAddSendSessionEntry } from './isAddSendSessionEntry';

type AddSendAction = Extract<AppAction, { type: 'addSend' }>;

/**
 * The linear amplitude this action asks for, whichever way it asked.
 *
 * The send does not exist yet, so a relative request has nothing on the track to
 * measure from and is measured from unity instead — "6 dB down" on a send being
 * created means 6 dB below the full copy of the signal it taps.
 */
function requestedLevel(action: AddSendAction): LevelResolution {
    return resolveSendLevelFields(action.payload, SEND_LEVEL_LAW.unity);
}

function assessRequest(action: AddSendAction, context: HandlerValidationContext): LevelAssessment {
    const track = getPlannedTrackState(context, action.payload.trackId);
    const target = getPlannedTrackState(context, action.payload.busId);
    if (!track || !target) {
        return REFUSED_BY_GUARD;
    }
    if (!getTrackEligibility(track.kind).acceptsSend || !getTrackEligibility(target.kind).acceptsRoutingEndpoint) {
        return REFUSED_BY_GUARD;
    }
    if (track.sends.some((send) => send.busId === action.payload.busId)) {
        return REFUSED_BY_GUARD;
    }
    return assessLevelResolution(requestedLevel(action));
}

export const handleAddSend = createHandler<'addSend'>({
    // Proven by the canReportConflict registry honesty spec; enables undo/redo step-over (#2881/#2878).
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedAbsent === true,
    validate: (action, context) => assessRequest(action, context).admitted,
    validationRefusalReason: (action, context) => {
        const assessment = assessRequest(action, context);
        return assessment.admitted ? null : assessment.reason;
    },
    validateSessionEntry: isAddSendSessionEntry,
    execute: (alpha, context) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        const target = state?.tracks.find((candidate) => candidate.id === alpha.payload.busId);
        if (
            (track && !getTrackEligibility(track.kind).acceptsSend) ||
            (target && !getTrackEligibility(target.kind).acceptsRoutingEndpoint)
        ) {
            if (alpha.payload.expectedAbsent || context?.replaysRecordedHistory === true) {
                return { status: 'conflict' };
            }
            return { status: 'no-write' };
        }
        const existing = track?.sends.some((send) => send.busId === alpha.payload.busId);
        if (existing) {
            return { status: 'conflict' };
        }
        const requested = requestedLevel(alpha);
        if (!requested.ok) {
            return { status: 'conflict', reason: requested.reason };
        }
        const runtimeEffect = setSend(
            alpha.payload.trackId,
            alpha.payload.busId,
            requested.linear,
            alpha.payload.preFader ?? false,
            { deferRuntimeEffect: true }
        );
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
        const label = 'Add send';
        const track = readPlannedDisplayTrack(alpha.payload.trackId, context);
        if (!track && alpha.payload.expectedAbsent !== true) {
            return { label, inverseAction: null };
        }
        const existing = track?.sends.find((state) => state.busId === alpha.payload.busId);
        // The inverse expects the level this action is about to write, stated
        // linearly whatever form the forward action used.
        const requested = requestedLevel(alpha);
        const preFader = alpha.payload.preFader ?? false;
        const redoAction: Extract<AppAction, { type: 'addSend' }> | undefined =
            existing || !requested.ok
                ? undefined
                : {
                      type: 'addSend',
                      payload: {
                          trackId: alpha.payload.trackId,
                          busId: alpha.payload.busId,
                          level: requested.linear,
                          preFader,
                          expectedAbsent: true,
                      },
                  };
        let inverseAction: Extract<AppAction, { type: 'removeSend' }> | null = null;
        if (!existing && requested.ok) {
            inverseAction = {
                type: 'removeSend',
                payload: {
                    trackId: alpha.payload.trackId,
                    busId: alpha.payload.busId,
                    expectedLevel: requested.linear,
                    expectedPreFader: preFader,
                },
            };
        }
        return { label, inverseAction, redoAction };
    },
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
