/** The strokes and fills of the overview strip that both of its heights share. */

import { resolveToken } from '#/utils/UI/resolveToken';
import { liftSignalColor, mixOklab, parseCssColor } from '#/utils/UI/signalInk';
import { UNSTYLED_TOKEN_COLOR } from '#/utils/UI/unstyledTokenColor';

import { getTimelineOverviewFrame, getTimelineOverviewX, type TimelineOverviewScale } from './timelineOverviewGeometry';
import { TIMELINE_OVERVIEW_PAINT } from './timelineOverviewPaint';
import { type BusyTrackStep } from './timelineOverviewShape';

/** How high the busiest part of the song stands on the compact strip. */
const SHAPE_MAX_HEIGHT = 12;

type FrameSpan = { left: number; width: number };

/** One neutral shape standing on the bottom of the strip. */
export function drawShape(
    ctx: CanvasRenderingContext2D,
    scale: TimelineOverviewScale,
    steps: readonly BusyTrackStep[],
    stripHeight: number
): void {
    const mostBusy = steps.reduce((most, step) => Math.max(most, step.count), 0);
    if (mostBusy === 0) {
        return;
    }

    ctx.fillStyle = resolveToken(TIMELINE_OVERVIEW_PAINT.shape.token, UNSTYLED_TOKEN_COLOR);
    ctx.globalAlpha = TIMELINE_OVERVIEW_PAINT.shape.alpha;
    ctx.beginPath();
    ctx.moveTo(0, stripHeight);
    let top = stripHeight;
    for (const step of steps) {
        const x = getTimelineOverviewX(scale, step.beat);
        ctx.lineTo(x, top);
        top = stripHeight;
        if (step.count > 0) {
            top -= Math.max(1, (step.count / mostBusy) * SHAPE_MAX_HEIGHT);
        }
        ctx.lineTo(x, top);
    }
    ctx.fill();
    ctx.globalAlpha = 1;
}

/** The visible range, on whole pixels so that its edge keeps its full contrast. */
export function getViewFrameSpan(scale: TimelineOverviewScale, scrollX: number): FrameSpan {
    const frame = getTimelineOverviewFrame(scale, scrollX);
    const left = Math.round(frame.left);
    return { left, width: Math.round(frame.left + frame.width) - left };
}

/** Painted before the song, so that the song stays visible inside the frame. */
export function drawViewGround(ctx: CanvasRenderingContext2D, { left, width }: FrameSpan, stripHeight: number): void {
    ctx.fillStyle = resolveToken(TIMELINE_OVERVIEW_PAINT.frame.ground, UNSTYLED_TOKEN_COLOR);
    ctx.fillRect(left, 0, width, stripHeight);
}

export function drawViewLine(
    ctx: CanvasRenderingContext2D,
    { left, width }: FrameSpan,
    stripHeight: number,
    isBright: boolean
): void {
    if (width <= 1) {
        return;
    }

    const { rest, bright } = TIMELINE_OVERVIEW_PAINT.frame;
    ctx.strokeStyle = resolveToken(isBright ? bright : rest, UNSTYLED_TOKEN_COLOR);
    ctx.lineWidth = 1;
    ctx.strokeRect(left + 0.5, 0.5, width - 1, stripHeight - 1);
}

/** A lifted colour as the theme fills a clip with it: with its share of the text colour mixed in. */
export function createClipInk(): (lifted: string) => string {
    const { ink, inkShare } = TIMELINE_OVERVIEW_PAINT.clip;
    const share = Number.parseFloat(resolveToken(inkShare, '0%')) / 100;
    const inkColor = parseCssColor(resolveToken(ink, UNSTYLED_TOKEN_COLOR));
    if (share === 0 || !inkColor) {
        return (lifted) => lifted;
    }

    const inked = new Map<string, string>();
    return (lifted) => {
        const known = inked.get(lifted);
        if (known !== undefined) {
            return known;
        }
        const color = parseCssColor(lifted);
        if (!color) {
            return lifted;
        }
        const [red, green, blue, alpha] = mixOklab(inkColor, share, color);
        const channels = [red, green, blue].map((channel) => Math.round(channel * 255)).join(', ');
        const next = `rgba(${channels}, ${String(alpha)})`;
        inked.set(lifted, next);
        return next;
    };
}

/** Lifts each distinct colour once, however many clips carry it. */
export function createSignalColorLifter(): (color: string) => string {
    const lifted = new Map<string, string>();
    return (color) => {
        const known = lifted.get(color);
        if (known !== undefined) {
            return known;
        }
        const next = liftSignalColor(color);
        lifted.set(color, next);
        return next;
    };
}
