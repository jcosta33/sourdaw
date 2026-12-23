/**
 * Spectrum Analyzer component.
 * Real-time FFT-based frequency display using Canvas2D.
 * Inspired by FabFilter Pro-Q style: perceptual tilt, logarithmic frequency axis.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { dbToYLiveAnalyser as dbToY, freqToLogX } from '#/components/daw/spectrumMath';
import { getMasterAnalyser, getTrackAnalyser, getAudioSampleRate } from '#/modules/AudioEngine/useCases';
import { METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, SCREEN_LABEL_FONT, screenColor } from '../renderers/screenPalette';
import { ScreenFrame } from './ScreenFrame';

type SpectrumAnalyzerProps = {
    trackId?: string;
    width?: number;
    height?: number;
    color?: string;
};

const FREQ_GRID_MARKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const FREQ_LABEL_MARKS = [100, 1000, 10000];
const DB_MARKS = [-72, METER_FLOOR_DB, -48, -36, -24, -12, 0];

/** Height of one 11px label line: dB labels are centred on their line and kept this far apart. */
const LABEL_LINE_PX = 11;
/** The frequency-label strip under the plot: one label line plus the screen inset. */
const LABEL_STRIP_PX = LABEL_LINE_PX + SCREEN_INSET_PX;
/** Width of the dB label column, sized for "-48" in the 11px label font. */
const DB_LABEL_COLUMN_PX = 20;
/** Horizontal grid lines start here, leaving the dB labels clear of every line. */
const GRID_GUTTER_PX = SCREEN_INSET_PX + DB_LABEL_COLUMN_PX + SCREEN_INSET_PX;

type Canvas2D = CanvasRenderingContext2D;

const drawGrid = (ctx: Canvas2D, width: number, plotHeight: number, maxFreq: number): void => {
    ctx.strokeStyle = screenColor.grid();
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const freq of FREQ_GRID_MARKS) {
        const x = Math.round(freqToLogX(freq, width, maxFreq)) + 0.5;
        if (x >= GRID_GUTTER_PX && x < width) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x, plotHeight);
        }
    }
    for (const db of DB_MARKS) {
        const y = Math.round(dbToY(db, plotHeight)) + 0.5;
        ctx.moveTo(GRID_GUTTER_PX, y);
        ctx.lineTo(width, y);
    }
    ctx.stroke();
};

/**
 * dB labels are centred on their grid line. A label is dropped when it would
 * leave the plot, or sit closer than one line height to the previously drawn
 * dB label. Grid lines are always drawn. Frequency labels sit in the strip below the plot.
 */
const drawLabels = (ctx: Canvas2D, width: number, height: number, plotHeight: number, maxFreq: number): void => {
    ctx.globalAlpha = 1;
    ctx.font = SCREEN_LABEL_FONT;
    ctx.fillStyle = screenColor.label();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    let previousLineY: number | null = null;
    for (const db of DB_MARKS) {
        const lineY = Math.round(dbToY(db, plotHeight)) + 0.5;
        const top = lineY - LABEL_LINE_PX / 2;
        const bottom = lineY + LABEL_LINE_PX / 2;
        const tooCloseToPrevious = previousLineY !== null && Math.abs(lineY - previousLineY) < LABEL_LINE_PX;
        if (tooCloseToPrevious || top < 0 || bottom > plotHeight) {
            continue;
        }
        ctx.fillText(`${db}`, SCREEN_INSET_PX, lineY);
        previousLineY = lineY;
    }

    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'center';
    for (const freq of FREQ_LABEL_MARKS) {
        const x = freqToLogX(freq, width, maxFreq);
        const label = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
        ctx.fillText(label, x, height - SCREEN_INSET_PX);
    }
    ctx.textAlign = 'left';
};

/** Builds the tilted spectrum path once and strokes it wide then sharp. */
const drawTrace = (
    ctx: Canvas2D,
    width: number,
    plotHeight: number,
    maxFreq: number,
    freqData: Float32Array<ArrayBuffer>,
    sampleRate: number,
    traceColor: string
): void => {
    const fftSize = freqData.length;

    ctx.beginPath();
    for (let index = 1; index < fftSize; index++) {
        const freq = (index / fftSize) * (sampleRate / 2);
        if (freq < 20 || freq > 22000) {
            continue;
        }

        const x = freqToLogX(freq, width, maxFreq);
        const db = Math.max(-80, freqData[index]!);
        // Perceptual tilt: +3dB/octave above 1kHz
        const tiltedDb = db + 3 * Math.log2(Math.max(1, freq / 1000));
        const y = dbToY(tiltedDb, plotHeight);

        if (index === 1) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
    }

    ctx.strokeStyle = traceColor;
    ctx.globalAlpha = 0.18;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.25;
    ctx.stroke();
};

export const SpectrumAnalyzer = ({
    trackId,
    width = 300,
    height = 120,
    color,
}: SpectrumAnalyzerProps): ReactElement => {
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
        const plotHeight = height - LABEL_STRIP_PX;

        let rafId = 0;
        // Reused across frames — reallocated only if frequencyBinCount changes.
        let freqData: Float32Array<ArrayBuffer> | null = null;

        const draw = (): void => {
            const analyser = trackId ? (getTrackAnalyser(trackId) ?? getMasterAnalyser()) : getMasterAnalyser();

            const fftSize = analyser.frequencyBinCount;
            if (!freqData || freqData.length !== fftSize) {
                freqData = new Float32Array(fftSize);
            }
            analyser.getFloatFrequencyData(freqData);

            const sampleRate = getAudioSampleRate();
            const maxFreq = Math.min(22_000, sampleRate / 2);

            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.bed();
            ctx.fillRect(0, 0, width, height);

            drawGrid(ctx, width, plotHeight, maxFreq);

            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, width, plotHeight);
            ctx.clip();
            drawTrace(ctx, width, plotHeight, maxFreq, freqData, sampleRate, color ?? screenColor.trace());
            ctx.restore();

            drawLabels(ctx, width, height, plotHeight, maxFreq);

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
                aria-label="Spectrum analyzer"
                role="img"
            />
        </ScreenFrame>
    );
};
