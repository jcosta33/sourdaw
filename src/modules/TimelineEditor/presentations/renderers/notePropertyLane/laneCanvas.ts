import { resolveToken } from '#/utils/UI/resolveToken';

import { beatToPianoRollX } from '../../helpers/audibleNoteWindow';
import { BEATS_PER_BAR, resolveTimeLineWidth } from '../pianoRoll/gridRenderer';

/** What a lane paints into: its canvas, the box that sets its height and the viewport it shows. */
export type LaneCanvasTarget = {
    canvas: HTMLCanvasElement;
    container: HTMLElement;
    scrollElement: HTMLElement | null;
};

type LaneCanvas = {
    ctx: CanvasRenderingContext2D;
    dpr: number;
    height: number;
    viewportWidth: number;
    scrollPx: number;
};

/**
 * Sizes the backing store to the visible slice and leaves the context in content coordinates, the
 * space that hit testing and the DOM handles over the canvas use.
 */
export const prepareLaneCanvas = ({
    canvas,
    container,
    scrollElement,
    lead = 0,
}: LaneCanvasTarget & { lead?: number }): LaneCanvas | null => {
    const dpr = window.devicePixelRatio || 1;
    const height = container.getBoundingClientRect().height;
    // Viewport, not content extent: the wrapper around a lane carries the clip's width in CSS and owns
    // the scroll, and a backing store sized from the clip would outgrow what a canvas allows.
    // The scroller's `clientWidth` counts its lead-in padding, where the canvas never stands.
    const viewportWidth = (scrollElement?.clientWidth ?? 0) - lead;
    if (viewportWidth <= 0) {
        // Not laid out yet, or the panel is collapsed to nothing.
        return null;
    }

    canvas.width = Math.round(viewportWidth * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${viewportWidth}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return null;
    }

    // Snapped to whole device pixels so the picture does not shimmer while scrolling.
    const scrollDevicePx = Math.max(0, Math.round((scrollElement?.scrollLeft ?? 0) * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, -scrollDevicePx, 0);
    return { ctx, dpr, height, viewportWidth, scrollPx: scrollDevicePx / dpr };
};

type LaneGroundInput = LaneCanvas & {
    beatWidth: number;
    /** Lane-local y of the reference line. */
    midY: number;
    originBeat?: number;
    gridOriginBeat?: number;
};

/** The ground of every lane: its colour, the bar and beat lines of the grid and one reference line. */
export const drawLaneGround = ({
    ctx,
    dpr,
    height,
    viewportWidth,
    scrollPx,
    beatWidth,
    midY,
    originBeat = 0,
    gridOriginBeat = 0,
}: LaneGroundInput): void => {
    const barLine = resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)');
    const beatLine = resolveToken('--color-piano-roll-line-beat', 'rgba(255, 240, 218, 0.09)');
    const lineWidth = resolveTimeLineWidth(dpr);

    ctx.fillStyle = resolveToken('--color-piano-roll-lane', '#0a0908');
    ctx.fillRect(scrollPx, 0, viewportWidth, height);

    const songOrigin = Number.isFinite(gridOriginBeat) ? gridOriginBeat : 0;
    const firstSongBeat = Math.floor(scrollPx / beatWidth + originBeat + songOrigin);
    const lastSongBeat = Math.ceil((scrollPx + viewportWidth) / beatWidth + originBeat + songOrigin);
    for (let songBeat = firstSongBeat; songBeat <= lastSongBeat; songBeat++) {
        const lineX = Math.round(beatToPianoRollX(songBeat - songOrigin, beatWidth, originBeat));
        if (lineX < 0) {
            continue;
        }
        const isBar = ((songBeat % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR === 0;
        ctx.fillStyle = isBar ? barLine : beatLine;
        ctx.fillRect(lineX, 0, lineWidth, height);
    }

    ctx.fillStyle = beatLine;
    ctx.fillRect(scrollPx, Math.round(midY), viewportWidth, lineWidth);
};
