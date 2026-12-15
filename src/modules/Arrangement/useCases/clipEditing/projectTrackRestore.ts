import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { collectLiveClipIds } from '../../services/collectLiveClipIds';
import { buildRestoredTracks } from '../buildRestoredTracks';
import { mergeTakeLane } from '../comping/mergeTakeLane';
import { decodeRestoredTrackRows } from '../decodeRestoredTrackRows';
import { restoreTrackMatchesState } from '../restoreTrackMatchesState';

import { insertRestoredClips } from './insertRestoredClips';
import { type ShiftedOwnerState } from './ShiftedOwnerState';

export function projectTrackRestore(
    action: Extract<AppAction, { type: 'restoreTrack' }>,
    state: ShiftedOwnerState
): ShiftedOwnerState | null {
    if (!state.tracks) {
        return null;
    }
    const restored = decodeRestoredTrackRows(action.payload);
    const automationLanes = action.payload.automationLaneSnapshots;
    if (
        !restored ||
        !isExactAutomationLaneSnapshots(automationLanes) ||
        !restoreTrackMatchesState({
            payload: action.payload,
            restored,
            tracks: state.tracks,
            extraOccupiedClipIds: new Set(state.clips.map((owner) => owner.clip.id)),
        })
    ) {
        return null;
    }
    const tracks = buildRestoredTracks(state.tracks, action.payload, restored.track);
    const nextTrackIds = tracks.map((track) => track.id);
    let clips = state.clips;
    if (restored.track.clips.length > 0) {
        clips = insertRestoredClips(state.clips, restored.track.id, 0, restored.track.clips, nextTrackIds);
    }
    const liveLaneIds = new Set(state.lanes.map((lane) => lane.id));
    const lanes = [...state.lanes, ...automationLanes.filter((lane) => !liveLaneIds.has(lane.id))];
    const takeLanes = structuredClone([...state.takeLanes]);
    if (restored.takeLanes.length > 0) {
        const liveClipIds = collectLiveClipIds(tracks);
        for (const lane of restored.takeLanes) {
            mergeTakeLane(takeLanes, lane, liveClipIds);
        }
    }
    return { ...state, tracks, clips, lanes, takeLanes };
}
