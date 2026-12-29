import {
    ADMITTED,
    assessLevelResolution,
    CLIP_GAIN_LAW,
    type LevelAssessment,
    type LevelResolution,
    REFUSED_BY_GUARD,
    resolveLevelFields,
} from '#/utils/audioLevelLaw';
import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { decodeTrackSnapshot } from '../../stores/trackSnapshotDecode';
import { type Clip } from '../../stores/trackStore';
import { clampClipGain } from '../../transformers/clampClipGain';
import { setClipGain } from '../../useCases/clipEditing/setClipGain';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';
import { toGuardedHandlerExecutionResult } from '../toHandlerExecutionResult';

import { isSetClipGainSessionEntry } from './clipValueSessionEntryValidators';

type SetClipGainAction = Extract<AppAction, { type: 'setClipGain' }>;

function findClipLocation(clipId: string): { trackId: string; clip: Clip } | undefined {
    for (const track of getTrackStoreState()?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return { trackId: track.id, clip };
        }
    }
    return undefined;
}

function restoresClipInTrackAction(action: Extract<AppAction, { type: 'restoreTrack' }>, clipId: string): boolean {
    const restored = decodeTrackSnapshot(action.payload.trackSnapshot);
    return restored?.id === action.payload.trackId && restored.clips.some((clip) => clip.id === clipId);
}

function restoresClipInClipAction(action: Extract<AppAction, { type: 'restoreClip' }>, clipId: string): boolean {
    if (action.payload.clipId === clipId) {
        return true;
    }
    return action.payload.ripplePlan?.removedClips.some((clip) => clip.id === clipId) === true;
}

function nextPlannedClipTrackId(trackId: string | undefined, action: AppAction, clipId: string): string | undefined {
    if (action.type === 'removeAllTracks') {
        return undefined;
    }
    if (action.type === 'removeTrack') {
        return action.payload.trackId === trackId ? undefined : trackId;
    }
    if (action.type === 'removeClip' || action.type === 'discardDuplicatedClip') {
        return action.payload.clipId === clipId ? undefined : trackId;
    }
    if (action.type === 'restoreTrack') {
        return restoresClipInTrackAction(action, clipId) ? action.payload.trackId : trackId;
    }
    if (action.type === 'restoreClip') {
        return restoresClipInClipAction(action, clipId) ? action.payload.trackId : trackId;
    }
    return trackId;
}

function findPlannedClipTrackId(clipId: string, context: HandlerValidationContext): string | undefined {
    let trackId = findClipLocation(clipId)?.trackId;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        trackId = nextPlannedClipTrackId(trackId, action, clipId);
    }
    return trackId;
}

/** The linear amplitude this action asks for, whichever way it asked; the
 *  decibel forms resolve against the clip's live gain. */
function requestedGain(action: SetClipGainAction, currentGain: number): LevelResolution {
    return resolveLevelFields(
        { linear: action.payload.gain, absoluteDb: action.payload.gainDb, deltaDb: action.payload.deltaDb },
        currentGain,
        CLIP_GAIN_LAW
    );
}

function plannedClipFor(clipId: string, context: HandlerValidationContext) {
    const trackId = findPlannedClipTrackId(clipId, context);
    if (!trackId) {
        return undefined;
    }
    return getPlannedTrackState(context, trackId)?.clips.find((candidate) => candidate.id === clipId);
}

function assessRequest(action: SetClipGainAction, context: HandlerValidationContext): LevelAssessment {
    // A second `setClipGain` on the same clip in one batch must predict from
    // what an earlier action in it will leave the clip at: `validate` runs for
    // every action in the batch before any `execute`, so a live-only read
    // here would reject a legal compounding batch — including a grouped
    // undo's own atomic replay of two `setClipGain` inverses — as conflicted.
    const previousClip = plannedClipFor(action.payload.clipId, context);
    if (action.payload.expectedGain !== undefined) {
        if (previousClip === undefined || !Object.is(previousClip.gain, action.payload.expectedGain)) {
            return REFUSED_BY_GUARD;
        }
    }
    // The linear form has always been admitted without reading the clip, so
    // it still is; only a decibel request needs a level to resolve against.
    if (action.payload.gain !== undefined) {
        return ADMITTED;
    }
    if (previousClip === undefined) {
        return REFUSED_BY_GUARD;
    }
    return assessLevelResolution(requestedGain(action, previousClip.gain));
}

export const handleSetClipGain = createHandler<'setClipGain'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedGain !== undefined,
    validate: (action, context) => assessRequest(action, context).admitted,
    validationRefusalReason: (action, context) => {
        const assessment = assessRequest(action, context);
        return assessment.admitted ? null : assessment.reason;
    },
    execute: (alpha) => {
        const clip = findClipLocation(alpha.payload.clipId)?.clip;
        if (alpha.payload.expectedGain !== undefined && (!clip || !Object.is(clip.gain, alpha.payload.expectedGain))) {
            return { status: 'conflict' };
        }
        // A linear request against a missing clip has always resolved to
        // `no-write` through the writer's own miss; a decibel request has no
        // level to resolve against, so it refuses in the same shape rather than
        // reporting the absent clip as a silent one.
        if (!clip && alpha.payload.gain === undefined) {
            return { status: 'no-write' };
        }
        const requested = requestedGain(alpha, clip?.gain ?? 0);
        if (!requested.ok) {
            return { status: 'conflict', reason: requested.reason };
        }
        return toGuardedHandlerExecutionResult(setClipGain(alpha.payload.clipId, requested.linear), {
            guarded: alpha.payload.expectedGain !== undefined,
        });
    },
    describe: (alpha, context) => {
        // A second `setClipGain` on the same clip — or one following a
        // `restoreClip` / `restoreTrack` in the same batch — must predict from
        // what earlier actions leave the clip at: `describe` runs for every
        // action before any `execute`, so a live-only prediction here would
        // miss restored clips or build a stale `expectedGain`.
        let previousClip;
        if (context) {
            previousClip = plannedClipFor(alpha.payload.clipId, context);
        } else {
            previousClip = findClipLocation(alpha.payload.clipId)?.clip;
        }
        if (previousClip === undefined) {
            return { label: 'Set clip gain', inverseAction: null };
        }
        const requested = requestedGain(alpha, previousClip.gain);
        if (!requested.ok) {
            return { label: 'Set clip gain', inverseAction: null };
        }
        // Both replay legs predict through the same clamp the writer uses, the
        // same reason `handleSetTrackGain` freezes `restored`/`written` once: a
        // project file can hold a clip gain outside [0, 2] (an older law, a hand
        // edit), and an inverse or redo that promises that raw figure back can
        // never validate once the writer clamps it, conflicting forever.
        const restored = clampClipGain(previousClip.gain);
        const written = clampClipGain(requested.linear);
        return {
            label: 'Set clip gain',
            // The inverse expects the gain this action is about to write, clamped the same way the
            // write clamps it. That makes the undo compensable: it refuses instead of clobbering a
            // gain something else moved after the forward action landed. It restores the stored
            // amplitude linearly whatever form the forward action used.
            inverseAction: {
                type: 'setClipGain',
                payload: {
                    clipId: previousClip.id,
                    gain: restored,
                    expectedGain: written,
                },
            },
            // Without this, `redo.ts` would replay the forward action's own
            // `deltaDb`/`gainDb`, re-resolving it against whatever gain the clip
            // holds at redo time instead of the gain this `describe` actually
            // predicted — the redo could land somewhere the retained inverse never
            // expects, conflicting on every later undo. Stated linearly, the same
            // way the inverse is, so replay always lands exactly where forward
            // execution did.
            redoAction: {
                type: 'setClipGain',
                payload: {
                    clipId: previousClip.id,
                    gain: written,
                    expectedGain: restored,
                },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isSetClipGainSessionEntry,
});
