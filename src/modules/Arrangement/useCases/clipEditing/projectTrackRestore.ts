import { isExactAutomationLaneSnapshots } from '#/modules/Automation/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type ClipAutomationLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { collectLiveClipIds } from '../../services/collectLiveClipIds';
import { buildRestoredTracks } from '../buildRestoredTracks';
import { mergeTakeLane } from '../comping/mergeTakeLane';
import { decodeRestoredTrackRows, type DecodedRestoredTrackRows } from '../decodeRestoredTrackRows';
import { restoreTrackMatchesState } from '../restoreTrackMatchesState';

import { insertRestoredClips } from './insertRestoredClips';
import { type ShiftedOwnerState } from './ShiftedOwnerState';

type RestoreTrackAction = Extract<AppAction, { type: 'restoreTrack' }>;

function applyRestoredRows(options: {
    readonly state: ShiftedOwnerState;
    readonly restored: DecodedRestoredTrackRows;
    readonly automationLanes: readonly ClipAutomationLaneSnapshot[];
    readonly nextTrackIds: readonly string[];
    readonly liveClipIds: ReadonlySet<string>;
}): Pick<ShiftedOwnerState, 'clips' | 'lanes' | 'takeLanes'> {
    const { state, restored, automationLanes, nextTrackIds, liveClipIds } = options;
    let clips = state.clips;
    if (restored.track.clips.length > 0) {
        clips = insertRestoredClips(state.clips, restored.track.id, 0, restored.track.clips, nextTrackIds);
    }
    const liveLaneIds = new Set(state.lanes.map((lane) => lane.id));
    const lanes = [...state.lanes, ...automationLanes.filter((lane) => !liveLaneIds.has(lane.id))];
    const takeLanes = structuredClone([...state.takeLanes]);
    for (const lane of restored.takeLanes) {
        mergeTakeLane(takeLanes, lane, liveClipIds);
    }
    return { clips, lanes, takeLanes };
}

function projectNullTracksRestore(options: {
    readonly action: RestoreTrackAction;
    readonly state: ShiftedOwnerState;
    readonly restored: DecodedRestoredTrackRows;
    readonly automationLanes: readonly ClipAutomationLaneSnapshot[];
    readonly trackIds: readonly string[];
}): ShiftedOwnerState | null {
    const { action, state, restored, automationLanes, trackIds } = options;
    const presentTrackIds = new Set([...trackIds, ...state.clips.map((owner) => owner.owningTrackId)]);
    const occupiedClipIds = new Set(state.clips.map((owner) => owner.clip.id));
    if (
        !restoreTrackMatchesState({
            payload: { ...action.payload, routingPatches: [] },
            restored,
            tracks: [],
            presentTrackIds,
            occupiedClipIds,
        })
    ) {
        return null;
    }
    const nextTrackIds = [...presentTrackIds, restored.track.id];
    const rowLiveClipIds = new Set([...occupiedClipIds, ...restored.ownClipIds]);
    const updated = applyRestoredRows({
        state,
        restored,
        automationLanes,
        nextTrackIds,
        liveClipIds: rowLiveClipIds,
    });
    return { ...state, tracks: null, ...updated };
}

export function projectTrackRestore(
    action: RestoreTrackAction,
    state: ShiftedOwnerState,
    trackIds: readonly string[] = []
): ShiftedOwnerState | null {
    const restored = decodeRestoredTrackRows(action.payload);
    const automationLanes = action.payload.automationLaneSnapshots;
    if (!restored || !isExactAutomationLaneSnapshots(automationLanes)) {
        return null;
    }
    if (!state.tracks) {
        return projectNullTracksRestore({ action, state, restored, automationLanes, trackIds });
    }
    if (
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
    const liveClipIds = collectLiveClipIds(tracks);
    const updated = applyRestoredRows({ state, restored, automationLanes, nextTrackIds, liveClipIds });
    return { ...state, tracks, ...updated };
}
