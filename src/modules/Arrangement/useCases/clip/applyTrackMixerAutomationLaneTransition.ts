import { getAutomationLanes, removeAutomationLane, restoreAutomationLanes } from '#/modules/Automation/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type ClipAutomationLaneSnapshot } from '../../events/arrangementClipStateSnapshots';

import { isTrackMixerAutomationLane } from './readTrackMixerAutomationLanes';

function sortById(lanes: readonly ClipAutomationLaneSnapshot[]): ClipAutomationLaneSnapshot[] {
    return [...lanes].sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Pure freshness check for `applyTrackMixerAutomationLaneTransition`:
 * - Live track-level `gain`/`pan` lanes for `trackId` (sorted by `id`) must
 *   equal `expectedLanes` (sorted by `id`).
 * - No `replacementLanes` entry absent from `expectedLanes` may collide with any
 *   live lane id in the automation store.
 */
export function trackMixerAutomationLaneTransitionMatchesStore(
    trackId: string,
    expectedLanes: readonly ClipAutomationLaneSnapshot[],
    replacementLanes: readonly ClipAutomationLaneSnapshot[],
    liveLanes: readonly ClipAutomationLaneSnapshot[] = getAutomationLanes()
): boolean {
    const liveMixerLanes = liveLanes.filter((lane) => isTrackMixerAutomationLane(lane, trackId));
    if (!valuesEqual(sortById(liveMixerLanes), sortById(expectedLanes))) {
        return false;
    }

    const expectedIds = new Set(expectedLanes.map((lane) => lane.id));
    const liveLaneIds = new Set(liveLanes.map((lane) => lane.id));
    return !replacementLanes.some((lane) => !expectedIds.has(lane.id) && liveLaneIds.has(lane.id));
}

/**
 * Move `trackId`'s track-level mixer (`gain`/`pan`) automation lanes from
 * `expectedLanes` to `replacementLanes`. Restores missing replacement lanes
 * first (verifying they appear in the store because `restoreAutomationLanes` is
 * void and drops the batch on failure), then removes expected lanes absent from
 * replacement.
 */
export function applyTrackMixerAutomationLaneTransition(
    trackId: string,
    expectedLanes: readonly ClipAutomationLaneSnapshot[],
    replacementLanes: readonly ClipAutomationLaneSnapshot[]
): boolean {
    if (!trackMixerAutomationLaneTransitionMatchesStore(trackId, expectedLanes, replacementLanes)) {
        return false;
    }

    const expectedIds = new Set(expectedLanes.map((lane) => lane.id));
    const replacementIds = new Set(replacementLanes.map((lane) => lane.id));
    const lanesToRestore = replacementLanes.filter((lane) => !expectedIds.has(lane.id));
    if (lanesToRestore.length > 0) {
        restoreAutomationLanes(lanesToRestore);
        const liveLaneIds = new Set(getAutomationLanes().map((lane) => lane.id));
        if (!lanesToRestore.every((lane) => liveLaneIds.has(lane.id))) {
            return false;
        }
    }
    for (const lane of expectedLanes) {
        if (!replacementIds.has(lane.id)) {
            removeAutomationLane(lane.id);
        }
    }
    return true;
}
