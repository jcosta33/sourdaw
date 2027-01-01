import { type ClipFieldEditAction, type ClipFieldReplayContext, projectClipFields } from './projectClipFields';
import { type ShiftedOwnerState } from './ShiftedOwnerState';

/**
 * Projects an edit of one clip's own fields onto the replay state through the writer's law, so an action
 * planned after the edit in the same batch (a split) reads the clip the edit leaves. Only a track carries
 * the whole clip an edit writes, so a state whose tracks are unknown keeps its geometry as it is.
 */
export function projectClipFieldEdit(
    action: ClipFieldEditAction,
    state: ShiftedOwnerState,
    _trackIds: readonly string[],
    replayContext?: ClipFieldReplayContext
): ShiftedOwnerState {
    const owner = state.clips.find((candidate) => candidate.clip.id === action.payload.clipId);
    const track = owner && state.tracks?.find((candidate) => candidate.id === owner.owningTrackId);
    if (!owner || !track || !state.tracks) {
        return state;
    }
    const projected = structuredClone(track);
    projectClipFields(action, projected, replayContext);
    const clip = projected.clips.find((candidate) => candidate.id === action.payload.clipId);
    if (!clip) {
        return state;
    }
    return {
        ...state,
        tracks: state.tracks.map((candidate) => (candidate.id === track.id ? projected : candidate)),
        clips: state.clips.map((candidate) =>
            candidate === owner ? { owningTrackId: owner.owningTrackId, clip } : candidate
        ),
    };
}
