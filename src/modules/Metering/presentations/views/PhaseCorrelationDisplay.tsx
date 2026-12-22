/**
 * Phase Correlation Meter component.
 * Displays mono compatibility as a horizontal bar from -1 to +1.
 * Canvas2D rendering with smoothed correlation value.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { DawMeterFrame } from '#/components/daw/DawMeterFrame';
import { getMasterStereoAnalysers, PhaseCorrelationMeter as PhaseMeter } from '#/modules/AudioEngine/useCases';

import { SCREEN_LABEL_FONT, screenColor } from '../renderers/screenPalette';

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
const SEGMENT_ALPHA = 0.75;
const LABEL_INSET_PX = 4;
const INDICATOR_INSET_PX = 4;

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

const drawTrack = (ctx: Canvas2D, width: number, height: number, barH: number): void => {
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.bed();
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = screenColor.grid();
    ctx.fillRect(TRACK_INSET_PX, BAR_TOP_PX, width - TRACK_INSET_PX * 2, barH);
};

/** Fill from the centre to the value as 3px segments with 1px gaps, clipped to the fill's extent. */
const drawFillSegments = (ctx: Canvas2D, fromX: number, toX: number, barH: number, color: string): void => {
    ctx.globalAlpha = SEGMENT_ALPHA;
    ctx.fillStyle = color;
    for (let x = fromX; x < toX; x += SEGMENT_PX + SEGMENT_GAP_PX) {
        const segmentW = Math.min(SEGMENT_PX, toX - x);
        ctx.fillRect(x, BAR_TOP_PX, segmentW, barH);
    }
};

const drawLabels = (ctx: Canvas2D, width: number, height: number, midX: number): void => {
    ctx.globalAlpha = 1;
    ctx.font = SCREEN_LABEL_FONT;
    ctx.fillStyle = screenColor.label();
    ctx.textBaseline = 'bottom';
    const baselineY = height - 1;
    ctx.textAlign = 'left';
    ctx.fillText('-1', LABEL_INSET_PX, baselineY);
    ctx.textAlign = 'center';
    ctx.fillText('0', midX, baselineY);
    ctx.textAlign = 'right';
    ctx.fillText('+1', width - LABEL_INSET_PX, baselineY);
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

        let rafId = 0;
        // Reused across frames — reallocated only if fftSize changes.
        let left: Float32Array<ArrayBuffer> | null = null;
        let right: Float32Array<ArrayBuffer> | null = null;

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

            const indicatorX = midX + correlation * (midX - INDICATOR_INSET_PX);
            const color = correlationColor(correlation);
            drawFillSegments(ctx, Math.min(midX, indicatorX), Math.max(midX, indicatorX), barH, color);

            const markerX = Math.min(Math.max(indicatorX - MARKER_PX / 2, 0), width - MARKER_PX);
            ctx.globalAlpha = 1;
            ctx.fillStyle = color;
            ctx.fillRect(markerX, BAR_TOP_PX, MARKER_PX, barH);

            drawLabels(ctx, width, height, midX);

            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(rafId);
    }, [width, height]);

    return (
        <DawMeterFrame>
            <div
                role="meter"
                aria-label="Phase correlation meter"
                aria-valuemin={-1}
                aria-valuemax={1}
                aria-valuenow={0}
            >
                <canvas ref={canvasRef} width={width} height={height} className="block" aria-hidden="true" />
            </div>
        </DawMeterFrame>
    );
};
