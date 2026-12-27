/**
 * Oscilloscope component.
 * Real-time waveform display on a Canvas2D surface.
 * Can display master or per-track audio.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { getMasterAnalyser, getTrackAnalyser } from '#/modules/AudioEngine/useCases';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { screenColor } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

type OscilloscopeProps = {
    trackId?: string;
    width?: number;
    height?: number;
    color?: string;
};

type Canvas2D = CanvasRenderingContext2D;

type ScreenSize = { width: number; height: number };

/** Snaps a coordinate to the centre of a device pixel so a 1px line stays crisp. */
const snapToPixel = (value: number): number => Math.round(value) + 0.5;

const drawGrid = (ctx: Canvas2D, width: number, height: number): void => {
    const midY = height / 2;
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1;

    ctx.strokeStyle = screenColor.gridStrong();
    const centreY = snapToPixel(midY);
    ctx.beginPath();
    ctx.moveTo(0, centreY);
    ctx.lineTo(width, centreY);
    ctx.stroke();

    ctx.strokeStyle = screenColor.grid();
    ctx.beginPath();
    const upperQuarterY = snapToPixel(midY / 2);
    ctx.moveTo(0, upperQuarterY);
    ctx.lineTo(width, upperQuarterY);
    const lowerQuarterY = snapToPixel(midY + midY / 2);
    ctx.moveTo(0, lowerQuarterY);
    ctx.lineTo(width, lowerQuarterY);
    for (let x = 0; x < width; x += width / 8) {
        const snappedX = snapToPixel(x);
        ctx.moveTo(snappedX, 0);
        ctx.lineTo(snappedX, height);
    }
    ctx.stroke();
};

/** Builds the waveform path once, strokes a wide faint pass then a sharp pass over it. */
const drawTrace = (ctx: Canvas2D, plot: ScreenSize, data: Float32Array, traceColor: string): void => {
    const midY = plot.height / 2;
    const bufferLength = data.length;
    const sliceWidth = plot.width / bufferLength;
    let x = 0;

    ctx.beginPath();
    for (let index = 0; index < bufferLength; index++) {
        const sample = data[index]!;
        const y = midY - sample * midY * 0.9;
        if (index === 0) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
        x += sliceWidth;
    }

    ctx.strokeStyle = traceColor;
    ctx.globalAlpha = 0.18;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.25;
    ctx.stroke();
};

export const Oscilloscope = ({ trackId, width = 200, height = 80, color }: OscilloscopeProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return () => {};
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return () => {};
        }

        sizeScreenCanvas(canvas, ctx, width, height);
        const plot: ScreenSize = { width, height };
        let rafId = 0;
        // Reused across frames — reallocated only if frequencyBinCount changes.
        let data: Float32Array<ArrayBuffer> | null = null;

        const draw = (): void => {
            const analyser = trackId ? (getTrackAnalyser(trackId) ?? getMasterAnalyser()) : getMasterAnalyser();

            const bufferLength = analyser.frequencyBinCount;
            if (!data || data.length !== bufferLength) {
                data = new Float32Array(bufferLength);
            }
            analyser.getFloatTimeDomainData(data);

            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.bed();
            ctx.fillRect(0, 0, width, height);

            drawGrid(ctx, width, height);
            drawTrace(ctx, plot, data, color ?? screenColor.traceWave());

            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(rafId);
    }, [trackId, width, height, color]);

    return (
        <ScreenFrame>
            <canvas
                ref={canvasRef}
                width={width}
                height={height}
                style={{ width: `${width}px`, height: `${height}px` }}
                className="block"
                aria-label="Oscilloscope"
            />
        </ScreenFrame>
    );
};
