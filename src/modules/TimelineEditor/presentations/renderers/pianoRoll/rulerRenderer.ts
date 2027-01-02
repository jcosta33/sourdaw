import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { beatToPianoRollX } from '../../helpers/audibleNoteWindow';
import { RULER_HEIGHT } from '../../helpers/pianoRollConstants';

import { BEATS_PER_BAR, resolveTimeLineWidth, toDevicePixel } from './gridRenderer';

const BEAT_TICK_HEIGHT = 5;
const RULER_LABEL_INSET = 4;
const RULER_LABEL_BASELINE = 13;
/** Below this beat width the beat numbers would run into each other. */
const BEAT_NUMBER_MIN_BEAT_WIDTH = 48;

type DrawBeatRulerInput = {
    ctx: CanvasRenderingContext2D;
    startPx: number;
    widthPx: number;
    beatWidth: number;
    /** Device pixels per CSS pixel. */
    dpr: number;
    originBeat?: number;
    gridOriginBeat?: number;
};

/**
 * Draws the ruler across `[startPx, startPx + widthPx)` of content space. The
 * caller has already translated the context to content coordinates.
 */
export function drawBeatRuler(input: DrawBeatRulerInput): void {
    const { ctx, startPx, widthPx, beatWidth, dpr, originBeat = 0, gridOriginBeat = 0 } = input;
    // The canvas holds whole device pixels, so its height is not always the ruler's nominal one.
    const height = toDevicePixel(RULER_HEIGHT, dpr);
    const lineWidth = resolveTimeLineWidth(dpr);
    ctx.fillStyle = resolveToken('--color-piano-roll-ruler', '#080707');
    ctx.fillRect(startPx, 0, widthPx, height);

    const lineInk = resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)');
    const barNumberInk = resolveToken('--color-piano-roll-bar-number', '#f0ece7');
    const beatNumberInk = resolveToken('--color-piano-roll-beat-number', '#88837d');
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });

    // Starting at a bar line keeps a number that reaches into the slice from its left,
    // without ruling bars before the view's beat origin.
    const songOrigin = Number.isFinite(gridOriginBeat) ? gridOriginBeat : 0;
    const minBeat = Math.floor((originBeat + songOrigin) / BEATS_PER_BAR) * BEATS_PER_BAR || 0;
    const firstBeat = Math.max(
        minBeat,
        Math.floor((startPx / beatWidth + originBeat + songOrigin) / BEATS_PER_BAR) * BEATS_PER_BAR
    );
    const lastBeat = Math.ceil((startPx + widthPx) / beatWidth + originBeat + songOrigin);
    for (let beat = firstBeat; beat <= lastBeat; beat++) {
        const x = toDevicePixel(beatToPianoRollX(beat - songOrigin, beatWidth, originBeat), dpr);
        const barNumber = Math.floor(beat / BEATS_PER_BAR) + 1;
        const beatInBar = ((beat % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR;

        ctx.fillStyle = lineInk;
        if (beatInBar === 0) {
            ctx.fillRect(x, 0, lineWidth, height);
            ctx.fillStyle = barNumberInk;
            ctx.fillText(String(barNumber), x + RULER_LABEL_INSET, RULER_LABEL_BASELINE);
            continue;
        }
        ctx.fillRect(x, height - BEAT_TICK_HEIGHT, lineWidth, BEAT_TICK_HEIGHT);
        if (beatWidth >= BEAT_NUMBER_MIN_BEAT_WIDTH) {
            ctx.fillStyle = beatNumberInk;
            ctx.fillText(`${barNumber}.${beatInBar + 1}`, x + RULER_LABEL_INSET, RULER_LABEL_BASELINE);
        }
    }
}

type PaintRulerInput = {
    ruler: HTMLCanvasElement | null;
    /** The scroll offset the ruler was last painted at. */
    paintedScrollRef: { current: number | null };
    gridDirty: boolean;
    dpr: number;
    /** The backing store's width, in device pixels. */
    targetWidth: number;
    viewportWidth: number;
    scrollPx: number;
    scrollDevicePx: number;
    beatWidth: number;
    originBeat?: number;
    gridOriginBeat?: number;
};

/** Repainted only for a new grid or a new horizontal offset: nothing else moves on the ruler. */
export function paintRuler(input: PaintRulerInput): void {
    const { ruler, paintedScrollRef, gridDirty, dpr, targetWidth, viewportWidth, scrollPx, scrollDevicePx } = input;
    const ctx = ruler?.getContext('2d');
    if (!ruler || !ctx) {
        return;
    }
    if (!gridDirty && scrollDevicePx === paintedScrollRef.current) {
        return;
    }
    const targetHeight = Math.round(RULER_HEIGHT * dpr);
    if (ruler.width !== targetWidth || ruler.height !== targetHeight) {
        ruler.width = targetWidth;
        ruler.height = targetHeight;
        ruler.style.width = `${viewportWidth}px`;
        // Shown at any other height the backing store is resampled, which blurs its last device row.
        ruler.style.height = `${targetHeight / dpr}px`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, -scrollDevicePx, 0);
    drawBeatRuler({
        ctx,
        startPx: scrollPx,
        widthPx: viewportWidth,
        beatWidth: input.beatWidth,
        dpr,
        originBeat: input.originBeat,
        gridOriginBeat: input.gridOriginBeat,
    });
    paintedScrollRef.current = scrollDevicePx;
}
