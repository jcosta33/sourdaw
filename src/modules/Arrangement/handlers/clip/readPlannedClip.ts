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

/** Whether the action may change the clip: it names the clip, rewrites the clip's track, or rewrites clips it does not name. */
export function touchesClip(action: AppAction, clip: Clip): boolean {
    if (CLIP_WIDE_ACTION_TYPES.has(action.type) || shiftsUnnamedClips(action)) {
        return true;
    }
    if (TRACK_CLIP_ACTION_TYPES.has(action.type) && mentions(action.payload, clip.trackId)) {
        return true;
    }
    return mentions(action.payload, clip.id);
}

export function isSplitAction(action: AppAction): boolean {
    return SPLIT_ACTION_TYPES.has(action.type);
}

/** Whether `projectTrackAction` projects the action's effect on the clip's fields exactly. */
export function projectsClip(action: AppAction, clip: Clip): boolean {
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
        if (!touchesClip(action, clip)) {
            continue;
        }
        if (isSplitAction(action)) {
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
