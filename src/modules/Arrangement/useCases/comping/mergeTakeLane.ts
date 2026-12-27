import { type TakeLane } from '../../models/TakeLane';

import { laneWithClipIds } from './laneWithClipIds';
import { reconcileLane } from './reconcileLane';
import { resolveTakeLaneIndex } from './resolveTakeLaneIndex';

/**
 * Merges a captured take lane into `lanes` in place, filtering takes, regions, and
 * base-gap sources against `liveClipIds` (or preserving captured clipless takes when
 * `liveClipIds` is `null`) and reconciling into any existing lane for the same id or
 * track. Returns `true` when `lanes` changed.
 */
export function mergeTakeLane(
    lanes: TakeLane[],
    lane: TakeLane,
    liveClipIds: ReadonlySet<string> | null,
    laneIndex = lanes.length
): boolean {
    const filtered = liveClipIds === null ? structuredClone(lane) : laneWithClipIds(lane, liveClipIds);
    const existingIndex = resolveTakeLaneIndex(lanes, lane);
    const existing = existingIndex === -1 ? undefined : lanes[existingIndex];
    if (existing) {
        const placedTakeIds = filtered.takes.map((take) => take.id);
        const merged = reconcileLane(existing, lane, placedTakeIds, filtered.baseGapAudioSources ?? []);
        if (!merged) {
            return false;
        }
        lanes[existingIndex] = merged;
        return true;
    }
    const insertAt = Math.min(laneIndex, lanes.length);
    lanes.splice(insertAt, 0, filtered);
    return true;
}
