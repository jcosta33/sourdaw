import { type timelineEditingStore, type trackStore } from '#/modules/Arrangement/stores';
import { getInlineAutomationLaneIds } from '#/modules/Arrangement/useCases';
import { type automationStore } from '#/modules/Automation/stores';

import { type AutomationCommandTarget } from '../models/CommandContext';

type TargetSnapshots = {
    tracks: ReturnType<typeof trackStore.getSnapshot>;
    automation: ReturnType<typeof automationStore.getSnapshot>;
    timelineEditing: ReturnType<typeof timelineEditingStore.getSnapshot>;
};

/**
 * Picks among the lanes the Automation panel shows for the selected track, and never guesses: with
 * several, only one may be open, whether expanded in the panel or drawn inline in the timeline.
 */
export function resolveAutomationCommandTarget({
    tracks,
    automation,
    timelineEditing,
}: TargetSnapshots): AutomationCommandTarget {
    const selectedTrack = tracks?.tracks.find((track) => track.id === tracks.selectedTrackId);
    if (!tracks || !selectedTrack) {
        return { status: 'unavailable', reason: 'Select a track first.' };
    }
    const trackLanes = automation?.lanes.filter((lane) => lane.trackId === selectedTrack.id && !lane.clipId) ?? [];
    if (trackLanes.length === 0) {
        return { status: 'unavailable', reason: 'Create an automation lane on the selected track first.' };
    }
    let candidates = trackLanes;
    let inlineLaneIds: ReadonlySet<string> = new Set();
    if (trackLanes.length > 1) {
        inlineLaneIds = getInlineAutomationLaneIds({
            tracks: tracks.tracks,
            lanes: trackLanes,
            editing: timelineEditing ?? null,
        });
        candidates = trackLanes.filter((lane) => !lane.collapsed || inlineLaneIds.has(lane.id));
    }
    const [target, ...others] = candidates;
    if (target && others.length === 0) {
        return { status: 'available', laneId: target.id };
    }
    // Collapsing a lane in the panel leaves it drawn inline, so that case names the other control first.
    if (candidates.some((lane) => inlineLaneIds.has(lane.id))) {
        return {
            status: 'unavailable',
            reason: 'Turn off Inline automation and expand only the lane you want to change.',
        };
    }
    return { status: 'unavailable', reason: 'Expand only the automation lane you want to change.' };
}
