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

/**
 * The words of a row say it is muted, so that colour is not the only sign. They come first, so
 * that fitting a long name into a narrow row never cuts them.
 */
export function folderRowTitle(track: { name: string; muted: boolean }): string {
    const mutedPrefix = track.muted ? 'MUTED  ·  ' : '';
    return `${mutedPrefix}${track.name.toUpperCase()}`;
}

/** A selected row keeps its ground and is marked by a line along its top and along its bottom. */
export const SELECTED_ROW_LINE_ALPHA = 0.35;
export const SELECTED_ROW_LINE_CSS_PX = 1;
/** The dashed ends of the loop range, in the tertiary text ink. */
export const LOOP_EDGE_ALPHA = 0.4;
export const TAKE_ROW_HEIGHT = 16;
export const TAKE_FILL_ALPHA = { selected: 0.08, unselected: 0.03 };
export const TAKE_BORDER_ALPHA = { selected: 0.2, unselected: 0.08 };
export const COMP_REGION_ALPHA = 0.12;
