import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';
import { projectClipReplayPrefix } from '../../useCases/clipEditing/projectClipReplayPrefix';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { getPlannedTrackState } from '../getPlannedTrackState';

/** The action types whose effect on a clip's fields `projectTrackAction` projects exactly. */
const PROJECTED_CLIP_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'renameClip',
    'muteClip',
    'lockClip',
    'setClipColor',
    'setClipFade',
    'setClipGain',
    'trimClipEnd',
    'nudgeClip',
    'trimClipStart',
    'slipClipContent',
]);

/**
 * Splits and their replays. Only the clip replay prefix projects them, from the fragments the split's own
 * plan writes, so a clip they touch is planned through that prefix.
 */
const SPLIT_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'splitClip',
    'restoreClipSplitState',
]);

/** The actions that move the fields an audio trim or slip capture guards: the head, the end and the source window. */
const AUDIO_SOURCE_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'nudgeClip',
    'trimClipStart',
    'trimClipEnd',
    'slipClipContent',
]);

/** Actions that rewrite clips without naming them: time ranges, whole projects and replayed history. */
const CLIP_WIDE_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'deleteTime',
    'insertTime',
    'duplicateTimeRange',
    'stripSilence',
    'consolidateSelection',
    'consolidateAllTracks',
    'bounceSelection',
    'cutClip',
    'pasteClip',
    'importMidiFile',
    'importAudioFile',
    'loadPreset',
    'removeAllTracks',
    'restoreTracks',
    'restoreTrackClipStates',
    'restoreTimeOperationState',
    'newProject',
    'undo',
    'redo',
    'playMacro',
    'restoreProjectVersion',
    'applyGroove',
    'quantizeTransients',
    'autoFixMix',
    'autoOrganizeProject',
    'repairProjectData',
]);

/** Actions that rewrite the clips a track holds and name only the track. */
const TRACK_CLIP_ACTION_TYPES: ReadonlySet<AppAction['type']> = new Set<AppAction['type']>([
    'discardCreatedTrack',
    'flattenTrack',
    'bounceInPlace',
    'freezeTrack',
    'unfreezeTrack',
    'restoreFreezeState',
    'restoreTrack',
    'switchTrackAlternative',
    'deleteTrackAlternative',
    'restoreTrackAlternativeState',
    'createCompGroup',
    'discardCreatedCompGroup',
]);

function mentions(value: unknown, clipId: string): boolean {
    if (value === clipId) {
        return true;
    }
    if (Array.isArray(value)) {
        return value.some((item) => mentions(item, clipId));
    }
    if (typeof value === 'object' && value !== null) {
        return Object.values(value).some((item) => mentions(item, clipId));
    }
    return false;
}

/** Ripple moves and ripple draws shift neighbours their payload does not name, and no projection plans that shift. */
function shiftsUnnamedClips(action: AppAction): boolean {
    return (action.type === 'moveClips' || action.type === 'drawClip') && action.payload.ripple;
}

function projectsClip(action: AppAction, clip: Clip): boolean {
    if (!PROJECTED_CLIP_ACTION_TYPES.has(action.type)) {
        return false;
    }
    // Audio trims and slips read captured source state that the projection does not carry.
    if (action.type === 'trimClipStart') {
        return clip.type !== 'audio';
    }
    if (action.type === 'slipClipContent') {
        return action.payload.clipType === 'midi' && clip.type !== 'audio';
    }
    return true;
}

/**
 * How the clip as the batch's earlier actions leave it is known: through the planned track, through the
 * clip replay prefix when a split touched it, or not at all when an earlier action touched it in a way
 * neither projects.
 */
type ClipPlan = 'track' | 'prefix' | 'unknown';

function planEarlierActions(clip: Clip, context: HandlerValidationContext): ClipPlan {
    let plan: ClipPlan = 'track';
    let gainEdited = false;
    for (const action of context.actions.slice(0, context.actionIndex)) {
        if (CLIP_WIDE_ACTION_TYPES.has(action.type) || shiftsUnnamedClips(action)) {
            return 'unknown';
        }
        const touchesTrack = TRACK_CLIP_ACTION_TYPES.has(action.type) && mentions(action.payload, clip.trackId);
        if (touchesTrack) {
            return 'unknown';
        }
        if (!mentions(action.payload, clip.id)) {
            continue;
        }
        if (SPLIT_ACTION_TYPES.has(action.type)) {
            plan = 'prefix';
        } else if (!projectsClip(action, clip)) {
            return 'unknown';
        }
        gainEdited ||= action.type === 'setClipGain';
    }
    // The replay prefix carries no clip gain, so a split after a gain edit leaves the plan unknown.
    return plan === 'prefix' && gainEdited ? 'unknown' : plan;
}

function readPrefixClip(clipId: string, context: HandlerValidationContext): Clip | undefined {
    return projectClipReplayPrefix(context.actions.slice(0, context.actionIndex))
        ?.tracks?.flatMap((track) => track.clips)
        .find((candidate) => candidate.id === clipId);
}

function readLiveClip(clipId: string): Clip | undefined {
    return getTrackStoreState()
        ?.tracks.flatMap((track) => track.clips)
        .find((candidate) => candidate.id === clipId);
}

/**
 * The clip as the batch's earlier actions leave it when a context is given, otherwise as the store
 * holds it now. A second edit of one clip in a batch plans against the first edit's result. When an
 * earlier action touched the clip in a way the plan does not project (a duplicate, an audio trim, a
 * clip-wide edit), the plan is unknown and the clip reads as absent, so no guard is checked or recorded
 * against a state the plan cannot vouch for.
 */
export function readPlannedClip(clipId: string, context?: HandlerValidationContext): Clip | undefined {
    const live = readLiveClip(clipId);
    if (!live || !context) {
        return live;
    }
    const plan = planEarlierActions(live, context);
    if (plan === 'unknown') {
        return undefined;
    }
    if (plan === 'prefix') {
        return readPrefixClip(clipId, context);
    }
    return getPlannedTrackState(context, live.trackId)?.clips.find((candidate) => candidate.id === clipId);
}

/**
 * The best capture of the clip when the batch's earlier actions leave it in a state the plan cannot
 * vouch for, and undefined when the plan knows it or the store holds no such clip: the clip the replay
 * prefix leaves, else the clip the store holds now. A description falls back to it so the edit still
 * records an inverse; that inverse may expect only what the edit itself writes, never a value read here.
 */
export function readUnplannedClip(clipId: string, context?: HandlerValidationContext): Clip | undefined {
    const live = readLiveClip(clipId);
    if (!live || !context || readPlannedClip(clipId, context)) {
        return undefined;
    }
    return readPrefixClip(clipId, context) ?? live;
}

/** The id under which a forward action mints a new clip, when its payload names one. */
function mintedClipId(action: AppAction): string | undefined {
    if (action.type === 'splitClip') {
        return action.payload.rightClipId;
    }
    if (
        action.type === 'duplicateClip' ||
        action.type === 'duplicateClipToNextBar' ||
        action.type === 'duplicateClipAt'
    ) {
        return action.payload.targetClipId;
    }
    if (action.type === 'addClip' || action.type === 'drawClip') {
        return action.payload.id;
    }
    return undefined;
}

/**
 * Whether the clip is one an earlier action of the batch mints (a split's right fragment, a duplicate's copy, an
 * added or drawn clip), so the store does not hold it when the batch is admitted. No plan reads such a clip and
 * the store holds nothing to capture, so an edit of it could record no inverse and must be refused rather than
 * committed without one. The source of a duplicate is held, so an edit of it still plans or captures it; and the
 * recorded legs that bring a clip back (a restored clip, a replayed split) mint nothing here, so a grouped undo
 * or redo is never refused by this.
 */
export function editsClipMintedEarlierInBatch(clipId: string, context?: HandlerValidationContext): boolean {
    // The batch is scanned before the store is read, so an unguarded edit that no earlier action mints for reads nothing.
    const minted = context?.actions.slice(0, context.actionIndex).some((action) => mintedClipId(action) === clipId);
    return minted === true && !readLiveClip(clipId);
}

/**
 * Whether an earlier action of the batch moved the clip's audio source fields. An audio trim or slip
 * captures and later requires those fields exactly; a rename, mute, colour or fade leaves them alone, so
 * the capture of the planned clip still holds, but a move leaves the plan unproven.
 */
export function audioSourceEditedEarlierInBatch(clipId: string, context?: HandlerValidationContext): boolean {
    return (
        context?.actions
            .slice(0, context.actionIndex)
            .some((action) => AUDIO_SOURCE_ACTION_TYPES.has(action.type) && mentions(action.payload, clipId)) ?? false
    );
}

/**
 * Whether an audio trim or slip must record no inverse: the plan knows the clip, but an earlier action
 * of the batch moved its source fields. The capture is of the planned clip, which an earlier rename or
 * mute leaves exact but a move does not.
 */
export function audioCaptureUnprovenByPlan(
    planned: Clip | undefined,
    clipId: string,
    context?: HandlerValidationContext
): boolean {
    return planned !== undefined && audioSourceEditedEarlierInBatch(clipId, context);
}
