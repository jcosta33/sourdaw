/**
 * Where things stand on the overview strip. The whole strip stands for the scroll range, so the
 * view frame reaches both of its ends.
 */

import { getTimelineHorizontalContentWidth } from '../../useCases/getTimelineHorizontalContentWidth';

import { getTimelineVisibleSpanPx } from './timelineVisibleSpan';

type TimelineExtentTracks = Parameters<typeof getTimelineHorizontalContentWidth>[0];

/** Narrower than this the frame could not be grabbed. */
const MIN_FRAME_WIDTH = 12;

type TimelineOverviewScaleInput = {
    stripWidth: number;
    /** The scroll range in timeline pixels, from the extent the scroll clamps share. */
    contentWidth: number;
    viewportWidth: number;
    pixelsPerBeat: number;
};

export type TimelineOverviewScale = TimelineOverviewScaleInput & {
    visibleWidth: number;
    maxScrollX: number;
};

export type TimelineOverviewFrame = { left: number; width: number };

export function getTimelineOverviewScale(input: TimelineOverviewScaleInput): TimelineOverviewScale {
    const visibleWidth = getTimelineVisibleSpanPx(input.viewportWidth, input.pixelsPerBeat);
    const contentWidth = Math.max(input.contentWidth, visibleWidth);
    return { ...input, contentWidth, visibleWidth, maxScrollX: contentWidth - visibleWidth };
}

/** The strip stands for the same scroll range as the scroll clamps. */
export function getTrackOverviewScale(
    tracks: TimelineExtentTracks,
    { stripWidth, viewportWidth, pixelsPerBeat }: Omit<TimelineOverviewScaleInput, 'contentWidth'>
): TimelineOverviewScale {
    const contentWidth = getTimelineHorizontalContentWidth(tracks, pixelsPerBeat);
    return getTimelineOverviewScale({ stripWidth, contentWidth, viewportWidth, pixelsPerBeat });
}

export function getTimelineOverviewX(scale: TimelineOverviewScale, beat: number): number {
    return ((beat * scale.pixelsPerBeat) / scale.contentWidth) * scale.stripWidth;
}

function clamp(value: number, max: number): number {
    return Math.max(0, Math.min(max, value));
}

function getFrameWidth(scale: TimelineOverviewScale): number {
    const trueWidth = (scale.visibleWidth / scale.contentWidth) * scale.stripWidth;
    return Math.min(scale.stripWidth, Math.max(MIN_FRAME_WIDTH, trueWidth));
}

export function getTimelineOverviewFrame(scale: TimelineOverviewScale, scrollX: number): TimelineOverviewFrame {
    const width = getFrameWidth(scale);
    if (scale.maxScrollX <= 0) {
        return { left: 0, width };
    }
    const progress = clamp(scrollX / scale.maxScrollX, 1);
    return { left: progress * (scale.stripWidth - width), width };
}

/** The scroll that puts the frame's left edge at `left`: the inverse of the frame. */
export function getTimelineOverviewScrollX(scale: TimelineOverviewScale, left: number): number {
    const travel = scale.stripWidth - getFrameWidth(scale);
    if (travel <= 0) {
        return 0;
    }
    return (clamp(left, travel) / travel) * scale.maxScrollX;
}

/** The frame's left edge once it is centred on a clicked point, held inside the strip. */
export function getTimelineOverviewJumpLeft(scale: TimelineOverviewScale, clickX: number): number {
    const width = getFrameWidth(scale);
    return clamp(clickX - width / 2, scale.stripWidth - width);
}
