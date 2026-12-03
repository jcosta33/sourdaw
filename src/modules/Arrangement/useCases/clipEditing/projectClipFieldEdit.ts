import { type ClipFieldEditAction, projectClipFields } from './projectClipFields';
import { type ShiftedOwnerState } from './ShiftedOwnerState';
import { startTrimShiftsStoredRows } from './startTrimShiftsStoredRows';

/**
 * Projects an edit of one clip's own fields onto the replay state through the writer's law, so an action
 * planned after the edit in the same batch (a split) reads the clip the edit leaves. Only a track carries
 * the whole clip an edit writes, so a state whose tracks are unknown keeps its geometry as it is.
 */
export function projectClipFieldEdit(action: ClipFieldEditAction, state: ShiftedOwnerState): ShiftedOwnerState {
    const owner = state.clips.find((candidate) => candidate.clip.id === action.payload.clipId);
    const track = owner && state.tracks?.find((candidate) => candidate.id === owner.owningTrackId);
    if (!owner || !track || !state.tracks) {
        return state;
    }
    if (action.type === 'trimClipStart' && startTrimShiftsStoredRows(action, owner.clip)) {
        // Like an audio source write, the rows this trim leaves are not projected, so no later action may plan from them.
        return { ...state, tracks: null };
    }
    const projected = structuredClone(track);
    projectClipFields(action, projected);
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
