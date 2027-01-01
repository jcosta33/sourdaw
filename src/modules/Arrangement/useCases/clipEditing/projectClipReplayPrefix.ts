import { getAutomationLanes } from '#/modules/Automation/useCases';
import { tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { type TempoSourceClock } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';
import { DEFAULT_TEMPO_BPM } from '#/utils/tempoDefaults';

import { type ClipAutomationLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type TakeLane } from '../../models/TakeLane';
import { getAlternativeClips } from '../../models/TrackAlternativeClips';
import { takeLaneStore } from '../../stores/takeLaneStore';
import { type Track } from '../../stores/trackStore';
import { getTrackStoreState } from '../getTrackStoreState';

import { capturedTimeline } from './capturedTimeline';
import { projectClipAction } from './projectClipAction';
import { type ClipFieldReplayContext } from './projectClipFields';
import { resolveTrackIdsThroughActions } from './resolveTrackIdsThroughActions';
import { type ShiftedOwnerState } from './ShiftedOwnerState';
import { tracksWithProjectedClips } from './tracksWithProjectedClips';

function resolveTrackIds(tracks: readonly Track[] | null, fallback: readonly string[]): readonly string[] {
    if (tracks) {
        return tracks.map((track) => track.id);
    }
    return fallback;
}

/** Exactly the geometry and automation clip removal and `undoRippleDelete` write, in group order.
 * Restored lanes matter even when that earlier removal did not ripple: a later
 * inverse may shift the clip the earlier inverse just brought back. */
export function projectClipReplayPrefix(
    priorActions: readonly AppAction[] = [],
    initial?: {
        readonly tracks: readonly Track[];
        readonly takeLanes: readonly TakeLane[];
        readonly automationLanes: readonly ClipAutomationLaneSnapshot[];
        readonly clock: TempoSourceClock;
    },
    replayContext?: ClipFieldReplayContext
): ShiftedOwnerState | null {
    const tracks = initial?.tracks ?? getTrackStoreState()?.tracks ?? [];
    let trackIds: readonly string[] = tracks.map((track) => track.id);
    const clock = structuredClone(
        initial?.clock ?? {
            tempo: transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM,
            changes: tempoMapStore.value?.changes ?? [],
        }
    );
    let state: ShiftedOwnerState = {
        clips: tracks.flatMap((track) => track.clips.map((clip) => ({ owningTrackId: track.id, clip }))),
        lanes: initial?.automationLanes ?? getAutomationLanes(),
        tracks,
        inactiveAlternativeClipNames: tracks.flatMap((track) =>
            track.alternatives
                .filter((alternative) => alternative.id !== track.activeAlternativeId)
                .flatMap((alternative) => getAlternativeClips(track, alternative).map((clip) => clip.name))
        ),
        takeLanes: structuredClone(initial?.takeLanes ?? takeLaneStore.value?.lanes ?? []),
        clock,
        timeline: capturedTimeline(clock),
    };
    for (const action of priorActions) {
        const currentTrackIds = resolveTrackIds(state.tracks, trackIds);
        const next = projectClipAction(state, action, currentTrackIds, replayContext);
        if (!next) {
            return null;
        }
        state = next;
        trackIds = resolveTrackIdsThroughActions(
            currentTrackIds.map((id) => ({ id })),
            [action]
        );
    }
    return { ...state, tracks: tracksWithProjectedClips(state) };
}
