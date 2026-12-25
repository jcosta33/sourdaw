import { getAutomationLanes } from '#/modules/Automation/useCases';

import { type ClipAutomationLaneSnapshot } from '../../events/arrangementClipStateSnapshots';

export type TrackAutomationLaneValue = ReturnType<typeof getAutomationLanes>[number];

/**
 * Single rule for track-level mixer automation lanes (`gain` and `pan` with no
 * `clipId`). Device-parameter, clip-scoped, and foreign-track lanes are excluded.
 */
export function isTrackMixerAutomationLane(
    lane: Pick<ClipAutomationLaneSnapshot, 'trackId' | 'clipId' | 'parameterId'>,
    trackId: string
): boolean {
    return lane.trackId === trackId && !lane.clipId && (lane.parameterId === 'gain' || lane.parameterId === 'pan');
}

/**
 * Full lane objects for every track-level `gain` or `pan` automation lane on
 * `trackId`. Mirrors `readClipScopedAutomationLanes` for the track mixer bake
 * and restore paths.
 */
export function readTrackMixerAutomationLanes(trackId: string): TrackAutomationLaneValue[] {
    return getAutomationLanes().filter((lane) => isTrackMixerAutomationLane(lane, trackId));
}
