/**
 * Phase Correlation Meter component.
 * Displays mono compatibility as a horizontal bar from -1 to +1.
 * Canvas2D rendering with smoothed correlation value.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { getMasterStereoAnalysers, PhaseCorrelationMeter as PhaseMeter } from '#/modules/AudioEngine/useCases';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, SCREEN_SEGMENT_ALPHA, screenColor, screenLabelFont } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

type PhaseCorrelationDisplayProps = {
    width?: number;
    height?: number;
};

type Canvas2D = CanvasRenderingContext2D;

const BAR_TOP_PX = 3;
const TRACK_INSET_PX = 2;
const LABEL_ROW_PX = 13;
const BAR_GAP_PX = 3;
const SEGMENT_PX = 3;
const SEGMENT_GAP_PX = 1;
const MARKER_PX = 2;
const INDICATOR_INSET_PX = 4;

const hasSignal = (samples: Float32Array): boolean => {
    for (let index = 0; index < samples.length; index += 1) {
        if (samples[index] !== 0) {
            return true;
        }
    }
    return false;
};

/** Safe above +0.5, hot above 0, clip at or below 0. */
const correlationColor = (correlation: number): string => {
    if (correlation > 0.5) {
        return screenColor.meterSafe();
    }
    if (correlation > 0) {
        return screenColor.meterHot();
    }
    return screenColor.meterClip();
};

/**
 * Paints the span from fromX to toX as 3px segments with 1px gaps, starting at fromX and clipped at toX.
 * It paints in the context's current fill and alpha, so the caller sets both first.
 * The segments share one path, so each pass is a single fill; they never overlap, so the pixels match.
 */
const drawSegments = (ctx: Canvas2D, fromX: number, toX: number, barH: number): void => {
    ctx.beginPath();
    for (let x = fromX; x < toX; x += SEGMENT_PX + SEGMENT_GAP_PX) {
        const segmentW = Math.min(SEGMENT_PX, toX - x);
        ctx.rect(x, BAR_TOP_PX, segmentW, barH);
    }
    ctx.fill();
};

const drawTrack = (ctx: Canvas2D, width: number, height: number, barH: number): void => {
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.bed();
    ctx.fillRect(0, 0, width, height);
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.grid();
    drawSegments(ctx, TRACK_INSET_PX, width - TRACK_INSET_PX, barH);
};

const drawLabels = (ctx: Canvas2D, width: number, height: number, midX: number): void => {
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.label();
    ctx.textBaseline = 'bottom';
    const baselineY = height - SCREEN_INSET_PX;
    ctx.textAlign = 'left';
    ctx.fillText('-1', SCREEN_INSET_PX, baselineY);
    ctx.textAlign = 'center';
    ctx.fillText('0', midX, baselineY);
    ctx.textAlign = 'right';
    ctx.fillText('+1', width - SCREEN_INSET_PX, baselineY);
};

export const PhaseCorrelationDisplay = ({ width = 160, height = 24 }: PhaseCorrelationDisplayProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const meterRef = useRef(new PhaseMeter());

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return undefined;
        }
        sizeScreenCanvas(canvas, ctx, width, height);

        let rafId = 0;
        // Reused across frames — reallocated only if fftSize changes.
        let left: Float32Array<ArrayBuffer> | null = null;
        let right: Float32Array<ArrayBuffer> | null = null;
        const labelFont = screenLabelFont();

        const draw = (): void => {
            const { left: leftAnalyser, right: rightAnalyser } = getMasterStereoAnalysers();
            if (!left || left.length !== leftAnalyser.fftSize) {
                left = new Float32Array(leftAnalyser.fftSize);
            }
            if (!right || right.length !== rightAnalyser.fftSize) {
                right = new Float32Array(rightAnalyser.fftSize);
            }
            leftAnalyser.getFloatTimeDomainData(left);
            rightAnalyser.getFloatTimeDomainData(right);

            const correlation = meterRef.current.update(left, right);

            // Scale: -1 (left) to +1 (right). The labels own the row at the bottom.
            const midX = width / 2;
            const barH = Math.max(6, height - BAR_TOP_PX - LABEL_ROW_PX - BAR_GAP_PX);

            drawTrack(ctx, width, height, barH);

            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.gridStrong();
            ctx.fillRect(Math.round(midX), BAR_TOP_PX, 1, barH);

            if (hasSignal(left) || hasSignal(right)) {
                const indicatorX = midX + correlation * (midX - INDICATOR_INSET_PX);
                const color = correlationColor(correlation);
                ctx.globalAlpha = SCREEN_SEGMENT_ALPHA;
                ctx.fillStyle = color;
                drawSegments(ctx, Math.min(midX, indicatorX), Math.max(midX, indicatorX), barH);

                const markerX = Math.min(Math.max(indicatorX - MARKER_PX / 2, 0), width - MARKER_PX);
                ctx.globalAlpha = 1;
                ctx.fillStyle = color;
                ctx.fillRect(markerX, BAR_TOP_PX, MARKER_PX, barH);
            }

            ctx.font = labelFont;
            drawLabels(ctx, width, height, midX);

            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(rafId);
    }, [width, height]);

    return (
        <ScreenFrame>
            <div
                role="meter"
                aria-label="Phase correlation meter"
                aria-valuemin={-1}
                aria-valuemax={1}
                aria-valuenow={0}
            >
                <canvas
                    ref={canvasRef}
                    width={width}
                    height={height}
                    style={{ width: `${width}px`, height: `${height}px` }}
                    className="block"
                    aria-hidden="true"
                />
            </div>
        </ScreenFrame>
    );
};
