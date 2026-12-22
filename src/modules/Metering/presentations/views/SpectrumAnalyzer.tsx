/**
 * Spectrum Analyzer component.
 * Real-time FFT-based frequency display using Canvas2D.
 * Inspired by FabFilter Pro-Q style: perceptual tilt, logarithmic frequency axis.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { DawMeterFrame } from '#/components/daw/DawMeterFrame';
import { dbToYLiveAnalyser as dbToY, freqToLogX } from '#/components/daw/spectrumMath';
import { getMasterAnalyser, getTrackAnalyser, getAudioSampleRate } from '#/modules/AudioEngine/useCases';
import { METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { SCREEN_LABEL_FONT, screenColor } from '../renderers/screenPalette';

type SpectrumAnalyzerProps = {
    trackId?: string;
    width?: number;
    height?: number;
    color?: string;
};

const FREQ_GRID_MARKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const FREQ_LABEL_MARKS = [100, 1000, 10000];
const DB_MARKS = [METER_FLOOR_DB, -48, -36, -24, -12, 0];

/** Height of one 11px label line, and the minimum gap between dB label lines. */
const LABEL_LINE_PX = 13;
const LABEL_INSET_PX = 2;

type Canvas2D = CanvasRenderingContext2D;

const drawGrid = (ctx: Canvas2D, width: number, height: number, maxFreq: number): void => {
    ctx.strokeStyle = screenColor.grid();
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const freq of FREQ_GRID_MARKS) {
        const x = Math.round(freqToLogX(freq, width, maxFreq)) + 0.5;
        if (x > 0 && x < width) {
            ctx.moveTo(x, 0);
            ctx.lineTo(x, height);
        }
    }
    for (const db of DB_MARKS) {
        const y = Math.round(dbToY(db, height)) + 0.5;
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
    }
    ctx.stroke();
};

/**
 * dB labels sit just below their grid line. A label is dropped when it would
 * sit closer than one line height to the previously drawn dB label, or when it
 * would run into the bottom frequency-label row or past the canvas edge. Grid
 * lines are always drawn.
 */
const drawLabels = (ctx: Canvas2D, width: number, height: number, maxFreq: number): void => {
    ctx.globalAlpha = 1;
    ctx.font = SCREEN_LABEL_FONT;
    ctx.fillStyle = screenColor.label();
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';

    const freqRowTop = height - LABEL_INSET_PX - LABEL_LINE_PX;
    let previousDbY: number | null = null;
    for (const db of DB_MARKS) {
        const y = dbToY(db, height);
        const top = y + LABEL_INSET_PX;
        const bottom = top + LABEL_LINE_PX;
        const tooCloseToPrevious = previousDbY !== null && Math.abs(y - previousDbY) < LABEL_LINE_PX;
        if (tooCloseToPrevious || bottom > freqRowTop || bottom > height) {
            continue;
        }
        ctx.fillText(`${db}`, LABEL_INSET_PX, top);
        previousDbY = y;
    }

    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'center';
    for (const freq of FREQ_LABEL_MARKS) {
        const x = freqToLogX(freq, width, maxFreq);
        const label = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
        ctx.fillText(label, x, height - LABEL_INSET_PX);
    }
    ctx.textAlign = 'left';
};

/** Builds the tilted spectrum path once, strokes it wide then sharp, and fills beneath it. */
const drawTrace = (
    ctx: Canvas2D,
    width: number,
    height: number,
    maxFreq: number,
    freqData: Float32Array<ArrayBuffer>,
    sampleRate: number,
    traceColor: string
): void => {
    const fftSize = freqData.length;
    let firstX = 0;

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
        const y = dbToY(tiltedDb, height);

        if (index === 1) {
            firstX = x;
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

    ctx.lineTo(width, height);
    ctx.lineTo(firstX, height);
    ctx.fillStyle = traceColor;
    ctx.globalAlpha = 0.1;
    ctx.fill();
    ctx.globalAlpha = 1;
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

            drawGrid(ctx, width, height, maxFreq);
            drawLabels(ctx, width, height, maxFreq);
            drawTrace(ctx, width, height, maxFreq, freqData, sampleRate, color ?? screenColor.trace());

            rafId = requestAnimationFrame(draw);
        };

        draw();
        return () => cancelAnimationFrame(rafId);
    }, [trackId, width, height, color]);

    return (
        <DawMeterFrame>
            <canvas
                ref={canvasRef}
                width={width}
                height={height}
                className="block"
                aria-label="Spectrum analyzer"
                role="img"
            />
        </DawMeterFrame>
    );
};
