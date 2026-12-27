import {
    cloneTrackAutomationLanes,
    getAutomationLanes,
    removeAutomationLane,
    restoreAutomationLanes,
} from '#/modules/Automation/useCases';

import { readTrackMixerAutomationLanes, type TrackAutomationLaneValue } from '../clip/readTrackMixerAutomationLanes';

export type CopiedMixerAutomation = {
    copiedLanes: TrackAutomationLaneValue[];
    remove: () => void;
    restore: () => void;
};

/**
 * Copy a source track's track-level gain/pan automation lanes onto a new track
 * whose mixer was kept live during a `new-track` bounce. Device and clip-scoped
 * lanes are excluded; the returned `remove`/`restore` pair wires the clone into
 * the bounce's undo/redo entry.
 */
export function copyTrackMixerAutomation(sourceTrackId: string, targetTrackId: string): CopiedMixerAutomation {
    const sourceLanes = readTrackMixerAutomationLanes(sourceTrackId);
    const copiedLanes = structuredClone(cloneTrackAutomationLanes(sourceLanes, targetTrackId));
    const copiedIds = new Set(copiedLanes.map((lane) => lane.id));

    return {
        copiedLanes,
        remove: () => {
            for (const lane of getAutomationLanes()) {
                if (copiedIds.has(lane.id)) {
                    removeAutomationLane(lane.id);
                }
            }
        },
        restore: () => {
            restoreAutomationLanes(copiedLanes);
        },
    };
}
