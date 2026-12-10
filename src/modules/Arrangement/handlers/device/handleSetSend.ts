import { type LevelResolution, resolveSendLevelFields } from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackEligibility } from '../../stores/trackEligibility';
import { setSend } from '../../useCases/device/sendManagement/setSend';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

type SetSendAction = Extract<AppAction, { type: 'setSend' }>;

/** The linear amplitude this action asks for, whichever way it asked; the
 *  decibel forms resolve against the send's live level. */
function requestedLevel(action: SetSendAction, currentLevel: number): LevelResolution {
    return resolveSendLevelFields(action.payload, currentLevel);
}

function findExistingSend(action: SetSendAction, context: HandlerValidationContext) {
    const track = getTrackStoreState()?.tracks.find((candidate) => candidate.id === action.payload.trackId);
    // A second `setSend` on the same send in one batch must predict from what
    // an earlier action in it will leave the send at: `validate` runs for
    // every action in the batch before any `execute`, so a live-only read
    // here would reject a legal compounding batch — including a grouped
    // undo's own atomic replay of two `setSend` inverses — as conflicted.
    const plannedSend = getPlannedTrackState(context, action.payload.trackId)?.sends.find(
        (send) => send.busId === action.payload.busId
    );
    return plannedSend ?? track?.sends.find((send) => send.busId === action.payload.busId);
}

function expectationsHold(action: SetSendAction, existing: { level: number; preFader: boolean }): boolean {
    return (
        (action.payload.expectedLevel === undefined || existing.level === action.payload.expectedLevel) &&
        (action.payload.expectedPreFader === undefined || existing.preFader === action.payload.expectedPreFader)
    );
}

/** Why the send level law refuses this request, or null when the guard or the law accepts it. */
function levelRefusal(action: SetSendAction, context: HandlerValidationContext): string | null {
    const state = getTrackStoreState();
    const track = state?.tracks.find((candidate) => candidate.id === action.payload.trackId);
    const target = state?.tracks.find((candidate) => candidate.id === action.payload.busId);
    if (
        !track ||
        !target ||
        !getTrackEligibility(track.kind).acceptsSend ||
        !getTrackEligibility(target.kind).acceptsRoutingEndpoint
    ) {
        return null;
    }
    const existing = findExistingSend(action, context);
    if (!existing || !expectationsHold(action, existing)) {
        return null;
    }
    const requested = requestedLevel(action, existing.level);
    return requested.ok ? null : requested.reason;
}

export const handleSetSend = createHandler<'setSend'>({
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedLevel !== undefined && action.payload.expectedPreFader !== undefined,
    validate: (action, context) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((candidate) => candidate.id === action.payload.trackId);
        const target = state?.tracks.find((candidate) => candidate.id === action.payload.busId);
        const eligible =
            !!track &&
            !!target &&
            getTrackEligibility(track.kind).acceptsSend &&
            getTrackEligibility(target.kind).acceptsRoutingEndpoint;
        if (!eligible) {
            // `execute`'s own eligibility branch reports a graceful `no-write`
            // unless a caller staked an expectation on the send existing; validate
            // must let that pass through rather than turn it into a batch conflict.
            return action.payload.expectedLevel === undefined && action.payload.expectedPreFader === undefined;
        }
        const existing = findExistingSend(action, context);
        if (!existing || !expectationsHold(action, existing)) {
            return false;
        }
        return requestedLevel(action, existing.level).ok;
    },
    validationRefusalReason: levelRefusal,
    execute: (alpha) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((candidate) => candidate.id === alpha.payload.trackId);
        const target = state?.tracks.find((candidate) => candidate.id === alpha.payload.busId);
        if (
            (track && !getTrackEligibility(track.kind).acceptsSend) ||
            (target && !getTrackEligibility(target.kind).acceptsRoutingEndpoint)
        ) {
            if (alpha.payload.expectedLevel !== undefined || alpha.payload.expectedPreFader !== undefined) {
                return { status: 'conflict' };
            }
            return { status: 'no-write' };
        }
        const existing = track?.sends.find((send) => send.busId === alpha.payload.busId);
        if (!existing) {
            return { status: 'conflict' };
        }
        if (
            (alpha.payload.expectedLevel !== undefined && existing.level !== alpha.payload.expectedLevel) ||
            (alpha.payload.expectedPreFader !== undefined && existing.preFader !== alpha.payload.expectedPreFader)
        ) {
            return { status: 'conflict' };
        }
        const requested = requestedLevel(alpha, existing.level);
        if (!requested.ok) {
            return { status: 'conflict', reason: requested.reason };
        }
        const runtimeEffect = setSend(
            alpha.payload.trackId,
            alpha.payload.busId,
            requested.linear,
            alpha.payload.preFader ?? existing.preFader,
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
    isNoop: (action) => {
        const existing = getTrackStoreState()
            ?.tracks.find((track) => track.id === action.payload.trackId)
            ?.sends.find((send) => send.busId === action.payload.busId);
        if (!existing) {
            return false;
        }
        if (
            (action.payload.expectedLevel !== undefined && existing.level !== action.payload.expectedLevel) ||
            (action.payload.expectedPreFader !== undefined && existing.preFader !== action.payload.expectedPreFader)
        ) {
            return false;
        }
        const requested = requestedLevel(action, existing.level);
        return (
            requested.ok &&
            existing.level === requested.linear &&
            (action.payload.preFader ?? existing.preFader) === existing.preFader
        );
    },
    describe: (alpha, context) => {
        const state = getTrackStoreState();
        const track = state?.tracks.find((time) => time.id === alpha.payload.trackId);
        const target = state?.tracks.find((time) => time.id === alpha.payload.busId);
        const label = 'Set send level';
        if (
            !track ||
            !target ||
            !getTrackEligibility(track.kind).acceptsSend ||
            !getTrackEligibility(target.kind).acceptsRoutingEndpoint
        ) {
            return { label, inverseAction: null };
        }
        // A second `setSend` on the same send in one batch must predict from what
        // an earlier action in it will leave the send at, the same reason a
        // repeated `setTrackGain` does: `describe` runs for every action before
        // any `execute`, so a live-only prediction here would build an inverse
        // whose `expectedLevel` the batch's own sequential execution can never
        // match.
        const plannedTrack = context ? getPlannedTrackState(context, alpha.payload.trackId) : undefined;
        const plannedSend = plannedTrack?.sends.find((send) => send.busId === alpha.payload.busId);
        const existing = plannedSend ?? track.sends.find((state) => state.busId === alpha.payload.busId);
        if (!existing) {
            return { label, inverseAction: null };
        }
        // The inverse puts back the stored amplitude and expects the one this
        // action is about to write, so it refuses rather than clobbering a level
        // something else moved. Both are stated linearly whatever form the
        // forward action used.
        const requested = requestedLevel(alpha, existing.level);
        if (!requested.ok) {
            return { label, inverseAction: null };
        }
        const requestedPreFader = alpha.payload.preFader ?? existing.preFader;
        const movesTapPointOnly = requestedPreFader !== existing.preFader && requested.linear === existing.level;
        return {
            label: movesTapPointOnly ? 'Set send pre-fader' : label,
            inverseAction: {
                type: 'setSend',
                payload: {
                    trackId: alpha.payload.trackId,
                    busId: alpha.payload.busId,
                    level: existing.level,
                    preFader: existing.preFader,
                    expectedLevel: requested.linear,
                    expectedPreFader: requestedPreFader,
                },
            },
            // Without this, `redo.ts` would replay the forward action's own
            // `deltaDb`/`gainDb`, re-resolving it against whatever level the send
            // holds at redo time instead of the level this `describe` actually
            // predicted — the redo could land somewhere the retained inverse never
            // expects, conflicting on every later undo. Stated linearly, the same
            // way the inverse is, so replay always lands exactly where forward
            // execution did.
            redoAction: {
                type: 'setSend',
                payload: {
                    trackId: alpha.payload.trackId,
                    busId: alpha.payload.busId,
                    level: requested.linear,
                    preFader: requestedPreFader,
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
