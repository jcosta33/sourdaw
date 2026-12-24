import {
    BEAT_RULER_HEIGHT,
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT,
    getAdjustmentLayerStripHeight,
    getArrangementBarHeight,
} from '#/modules/Arrangement/presentations/views';

import { CHORD_TRACK_LANE_HEIGHT } from './Timeline/ChordTrackLane';

type ArrangementChrome = {
    sectionCount: number;
    adjustmentLayerCount: number;
    hasChords: boolean;
};

/** Height of everything stacked above the track lanes in the timeline column. */
export function getArrangementChromeHeight(chrome: ArrangementChrome): number {
    return (
        getArrangementBarHeight(chrome.sectionCount) +
        getAdjustmentLayerStripHeight(chrome.adjustmentLayerCount) +
        BEAT_RULER_HEIGHT +
        (chrome.hasChords ? CHORD_TRACK_LANE_HEIGHT : 0)
    );
}

/** How much of its frame shows round the arrangement, on each side. */
export const ARRANGE_FRAME_PADDING = 5;

type ArrangementMinimumHeightInput = ArrangementChrome & {
    /** Height of the minimap strip under the lanes, or null while the plain scrollbar is there. */
    minimapHeight: number | null;
    /** Height of the one track row the lanes must always keep visible. */
    surfaceMinimumHeight: number;
    /** Requested height of the scratch pad under the lanes, or 0 while it is closed. */
    scratchPadHeight: number;
};

/**
 * The least height the arrangement can be given while still showing its frame and
 * chrome, one track row, the one strip under the lanes, and an open scratch pad.
 */
export function getArrangementMinimumHeight(input: ArrangementMinimumHeightInput): number {
    return (
        ARRANGE_FRAME_PADDING * 2 +
        getArrangementChromeHeight(input) +
        input.surfaceMinimumHeight +
        (input.minimapHeight ?? TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT) +
        input.scratchPadHeight
    );
}
