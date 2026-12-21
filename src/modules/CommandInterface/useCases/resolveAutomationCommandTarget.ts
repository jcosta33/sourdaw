import { type trackStore } from '#/modules/Arrangement/stores';
import { type automationStore } from '#/modules/Automation/stores';

import { type AutomationCommandTarget } from '../models/CommandContext';

type TargetSnapshots = {
    tracks: ReturnType<typeof trackStore.getSnapshot>;
    automation: ReturnType<typeof automationStore.getSnapshot>;
};

/** Picks among the lanes the Automation panel shows for the selected track, and never guesses. */
export function resolveAutomationCommandTarget({ tracks, automation }: TargetSnapshots): AutomationCommandTarget {
    const selectedTrack = tracks?.tracks.find((track) => track.id === tracks.selectedTrackId);
    if (!selectedTrack) {
        return { status: 'unavailable', reason: 'Select a track first.' };
    }
    const trackLanes = automation?.lanes.filter((lane) => lane.trackId === selectedTrack.id && !lane.clipId) ?? [];
    if (trackLanes.length === 0) {
        return { status: 'unavailable', reason: 'Create an automation lane on the selected track first.' };
    }
    const candidates = trackLanes.length === 1 ? trackLanes : trackLanes.filter((lane) => !lane.collapsed);
    const [target, ...others] = candidates;
    if (!target || others.length > 0) {
        return { status: 'unavailable', reason: 'Expand only the automation lane you want to change.' };
    }
    return { status: 'available', laneId: target.id };
}
