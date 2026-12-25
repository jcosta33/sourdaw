import { getAutomationLanes } from '#/modules/Automation/useCases';

import { isTrackMixerAutomationLane } from './isTrackMixerAutomationLane';

export type TrackAutomationLaneValue = ReturnType<typeof getAutomationLanes>[number];

/**
 * Full lane objects for every track-level `gain` or `pan` automation lane on
 * `trackId`. Mirrors `readClipScopedAutomationLanes` for the track mixer bake
 * and restore paths.
 */
export function readTrackMixerAutomationLanes(trackId: string): TrackAutomationLaneValue[] {
    return getAutomationLanes().filter((lane) => isTrackMixerAutomationLane(lane, trackId));
}
