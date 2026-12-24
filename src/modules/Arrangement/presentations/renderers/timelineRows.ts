/** Row facts both timeline renderers draw from. */

import { type TrackRenderModel } from '../../models/TimelineRenderModel';
import { getTrackEligibility } from '../../stores/trackEligibility';

export const EMPTY_TRACK_HINT = 'Drop audio/MIDI here or use Draw tool';

/**
 * The one row that carries the empty-track hint: the first empty one in project order whose clips
 * play. A clip drawn on a bus or folder row is never heard, so the hint would mislead there.
 */
export function findEmptyHintTrackId(tracks: readonly TrackRenderModel[]): string | null {
    const track = tracks.find(
        (candidate) => candidate.clips.length === 0 && getTrackEligibility(candidate.kind).rendersTrackContent
    );
    return track?.id ?? null;
}

const TAKE_ROW_HEIGHT = 16;
/** The space takes leave above the foot of their lane. */
export const TAKE_FOOT_GAP = 2;
/** The shortest take row that still holds its name. */
export const MIN_NAMED_TAKE_ROW_HEIGHT = 14;

/** The height of each of a lane's take rows: a full row, or less where that many would leave the lane. */
export function takeRowHeight(laneHeight: number, takeCount: number): number {
    return Math.min(TAKE_ROW_HEIGHT, (laneHeight - TAKE_FOOT_GAP) / takeCount);
}

/** The height of the box in a take row: a pixel under it, or half of a row too thin to spare one. */
export function takeBoxHeight(rowHeight: number): number {
    return Math.max(rowHeight - 1, rowHeight / 2);
}

export const TAKE_FILL_ALPHA = { selected: 0.08, unselected: 0.03 };
export const TAKE_BORDER_ALPHA = { selected: 0.2, unselected: 0.08 };
export const COMP_REGION_ALPHA = 0.12;
