/**
 * Wavetable 3D Display component.
 * Canvas2D 3D-like perspective rendering of wavetable frames.
 * Shows multiple waveform cycles stacked in depth.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { useFontRevision } from '#/components/useFontRevision';
import { useThemeRevision } from '#/components/useThemeRevision';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, screenColor, screenLabelFont } from '../renderers/screenPalette';

import { ScreenFrame } from './ScreenFrame';

type Wavetable3DProps = {
    /** Wavetable data: array of waveform frames (each frame is Float32Array of samples) */
    frames?: Float32Array[];
    width?: number;
    height?: number;
    color?: string;
};

function generateDefaultFrames(): Float32Array[] {
    const frameCount = 16;
    const samplesPerFrame = 128;
    const frames: Float32Array[] = [];
    for (let freq = 0; freq < frameCount; freq++) {
        const frame = new Float32Array(samplesPerFrame);
        const morph = freq / (frameCount - 1);
        for (let index = 0; index < samplesPerFrame; index++) {
            const time = (index / samplesPerFrame) * Math.PI * 2;
            frame[index] = Math.sin(time) * (1 - morph) + ((time % (Math.PI * 2)) / Math.PI - 1) * morph;
        }
        frames.push(frame);
    }
    return frames;
}

export const Wavetable3D = ({
    frames: inputFrames,
    width = 200,
    height = 150,
    color,
}: Wavetable3DProps): ReactElement => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const frames = inputFrames ?? generateDefaultFrames();
    // Repaints the draw effect on a theme switch, so the bed and traces take the new theme's colours.
    const themeRevision = useThemeRevision();
    // Repaints the draw effect when a web font loads, so labels drawn in a fallback are redrawn.
    const fontRevision = useFontRevision();

    // Sized on box changes only: frames are rebuilt on every render when no prop is given.
    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (canvas && ctx) {
            sizeScreenCanvas(canvas, ctx, width, height);
        }
    }, [width, height]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const labelFont = screenLabelFont();

        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = screenColor.bed();
        ctx.fillRect(0, 0, width, height);

        const traceColor = color ?? screenColor.trace();
        const frameCount = frames.length;
        const depthStep = (height * 0.5) / frameCount;
        const xShift = (width * 0.15) / frameCount;

        for (let freq = frameCount - 1; freq >= 0; freq--) {
            const frame = frames[freq]!;
            const yBase = height * 0.7 - freq * depthStep;
            const xOffset = freq * xShift;
            const alpha = 0.3 + 0.7 * (freq / frameCount);
            const waveWidth = width * 0.7;

            ctx.beginPath();
            for (let index = 0; index < frame.length; index++) {
                const x = xOffset + (index / frame.length) * waveWidth;
                const y = yBase - frame[index]! * depthStep * 2;
                if (index === 0) {
                    ctx.moveTo(x, y);
                } else {
                    ctx.lineTo(x, y);
                }
            }
            ctx.globalAlpha = alpha;
            ctx.strokeStyle = traceColor;
            ctx.lineWidth = 1;
            ctx.stroke();
        }
        ctx.globalAlpha = 1;

        // Labels sit in the bottom-left corner, clear of the traces.
        ctx.fillStyle = screenColor.label();
        ctx.font = labelFont;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(`${frameCount} frames`, SCREEN_INSET_PX, height - SCREEN_INSET_PX);
    }, [frames, width, height, color, themeRevision, fontRevision]);

    return (
        <ScreenFrame>
            <canvas
                ref={canvasRef}
                width={width}
                height={height}
                style={{ width: `${width}px`, height: `${height}px` }}
                className="block"
                aria-label="Wavetable 3D display"
                role="img"
            />
        </ScreenFrame>
    );
};
