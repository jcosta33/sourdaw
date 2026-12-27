/**
 * Stereo Goniometer (Lissajous) component.
 * X-Y oscilloscope showing L+R vs L-R on the screen, with a phosphor trail.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { useThemeRevision } from '#/components/useThemeRevision';
import { getMasterStereoAnalysers } from '#/modules/AudioEngine/useCases';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, SCREEN_POINT_ALPHA, screenColor, screenLabelFont } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

type GoniometerProps = {
    size?: number;
    color?: string;
};

type Canvas2D = CanvasRenderingContext2D;

type StereoSamples = { left: Float32Array<ArrayBuffer>; right: Float32Array<ArrayBuffer> };

type TracePlot = { cx: number; cy: number; scale: number };

/** Alpha of the wash that erases part of the trail each frame; destination-out uses only its alpha. */
const TRAIL_FADE_ALPHA = 0.1;
const POINT_SIZE = 1.5;
const TRAIL_FADE_COLOR = `rgba(0, 0, 0, ${TRAIL_FADE_ALPHA})`;

/**
 * Rotate a genuine left/right sample pair 45° into the mid/side (M/S) axes the
 * Lissajous trace is plotted on: M = (L+R)/√2 runs vertically (mono content
 * traces a straight vertical line), S = (L-R)/√2 runs horizontally (fully
 * out-of-phase content traces a straight horizontal line). Exported so the
 * rotation math is directly testable without mounting a canvas.
 */
export function computeLissajousPoint(left: number, right: number): { message: number; state: number } {
    return {
        message: (left + right) * Math.SQRT1_2,
        state: (left - right) * Math.SQRT1_2,
    };
}

const drawGrid = (ctx: Canvas2D, cx: number, cy: number, scale: number): void => {
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1;

    ctx.strokeStyle = screenColor.grid();
    ctx.beginPath();
    ctx.arc(cx, cy, scale, 0, Math.PI * 2);
    ctx.stroke();

    // Axis lines (rotated 45°): L runs top-left to bottom-right, R top-right to bottom-left.
    ctx.beginPath();
    ctx.moveTo(cx - scale, cy - scale);
    ctx.lineTo(cx + scale, cy + scale);
    ctx.moveTo(cx + scale, cy - scale);
    ctx.lineTo(cx - scale, cy + scale);
    ctx.stroke();

    ctx.strokeStyle = screenColor.gridStrong();
    ctx.beginPath();
    ctx.moveTo(cx, cy - scale);
    ctx.lineTo(cx, cy + scale);
    ctx.moveTo(cx - scale, cy);
    ctx.lineTo(cx + scale, cy);
    ctx.stroke();
};

/** Labels sit in the margin outside the ring, each anchored to its own corner or edge. */
const drawLabels = (ctx: Canvas2D, size: number, cy: number): void => {
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.label();

    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    ctx.fillText('M', size / 2, SCREEN_INSET_PX);
    ctx.textAlign = 'left';
    ctx.fillText('L', SCREEN_INSET_PX, SCREEN_INSET_PX);
    ctx.textAlign = 'right';
    ctx.fillText('R', size - SCREEN_INSET_PX, SCREEN_INSET_PX);

    ctx.textBaseline = 'middle';
    ctx.fillText('S', size - SCREEN_INSET_PX, cy);
};

const drawPoints = (ctx: Canvas2D, samples: StereoSamples, plot: TracePlot, pointColor: string): void => {
    ctx.globalAlpha = SCREEN_POINT_ALPHA;
    ctx.fillStyle = pointColor;
    for (let index = 0; index < samples.left.length; index++) {
        const { message, state } = computeLissajousPoint(samples.left[index] ?? 0, samples.right[index] ?? 0);
        ctx.fillRect(plot.cx + state * plot.scale, plot.cy - message * plot.scale, POINT_SIZE, POINT_SIZE);
    }
    ctx.globalAlpha = 1;
};

/** Fades the trail canvas in place so old points dim out over successive frames. */
const fadeTrail = (trailCtx: Canvas2D, size: number): void => {
    trailCtx.globalCompositeOperation = 'destination-out';
    trailCtx.fillStyle = TRAIL_FADE_COLOR;
    trailCtx.fillRect(0, 0, size, size);
    trailCtx.globalCompositeOperation = 'source-over';
};

export const Goniometer = ({ size = 120, color }: GoniometerProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    // A theme switch reruns the draw effect, which makes a fresh trail. The trail keeps
    // points in the colour they were drawn, so the old theme's points must not survive.
    const themeRevision = useThemeRevision();

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }
        sizeScreenCanvas(canvas, ctx, size, size);

        // Offscreen trail holds the phosphor decay between frames. Without it, points are drawn directly.
        const trailCanvas = document.createElement('canvas');
        const trailCtx = trailCanvas.getContext('2d');
        if (trailCtx) {
            sizeScreenCanvas(trailCanvas, trailCtx, size, size);
        }

        let rafId = 0;
        // Allocated once per effect. draw() refills these buffers in place and reallocates one
        // only when its analyser's fftSize changes.
        const plot: TracePlot = { cx: size / 2, cy: size / 2, scale: size * 0.35 };
        const samples: StereoSamples = { left: new Float32Array(0), right: new Float32Array(0) };
        const labelFont = screenLabelFont();

        const draw = (): void => {
            const { left, right } = getMasterStereoAnalysers();
            if (samples.left.length !== left.fftSize) {
                samples.left = new Float32Array(left.fftSize);
            }
            if (samples.right.length !== right.fftSize) {
                samples.right = new Float32Array(right.fftSize);
            }
            left.getFloatTimeDomainData(samples.left);
            right.getFloatTimeDomainData(samples.right);

            const pointColor = color ?? screenColor.traceStereo();

            if (trailCtx) {
                fadeTrail(trailCtx, size);
                drawPoints(trailCtx, samples, plot, pointColor);
            }

            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.bed();
            ctx.fillRect(0, 0, size, size);

            drawGrid(ctx, plot.cx, plot.cy, plot.scale);
            if (trailCtx) {
                ctx.drawImage(trailCanvas, 0, 0, size, size);
            } else {
                drawPoints(ctx, samples, plot, pointColor);
            }

            ctx.font = labelFont;
            drawLabels(ctx, size, plot.cy);

            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(rafId);
    }, [size, color, themeRevision]);

    return (
        <ScreenFrame>
            <canvas
                ref={canvasRef}
                width={size}
                height={size}
                style={{ width: `${size}px`, height: `${size}px` }}
                className="block"
                aria-label="Stereo goniometer"
                role="img"
            />
        </ScreenFrame>
    );
};
