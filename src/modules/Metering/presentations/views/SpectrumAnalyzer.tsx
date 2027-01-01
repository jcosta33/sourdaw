/**
 * Spectrum Analyzer component.
 * Real-time FFT-based frequency display using Canvas2D.
 * Inspired by FabFilter Pro-Q style: perceptual tilt, logarithmic frequency axis.
 */
import { type ReactElement, useRef, useEffect } from 'react';

import { dbToYLiveAnalyser as dbToY, freqToLogX, LIVE_ANALYSER_FLOOR_DB } from '#/components/daw/spectrumMath';
import {
    getMasterSpectrumAnalyser,
    getTrackSpectrumAnalyser,
    getAudioSampleRate,
} from '#/modules/AudioEngine/useCases';
import { METER_FLOOR_DB } from '#/utils/audioLevelLaw';

import { sizeScreenCanvas } from '../renderers/screenCanvas';
import { SCREEN_INSET_PX, screenColor, screenLabelFont } from '../renderers/screenPalette';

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
const MIN_DISPLAY_HZ = 20;
const MAX_DISPLAY_HZ = 22_000;

/** Height of one 11px label line: dB labels are centred on their line and kept this far apart. */
const LABEL_LINE_PX = 11;
/** The frequency-label strip under the plot: one label line plus the screen inset. */
const LABEL_STRIP_PX = LABEL_LINE_PX + SCREEN_INSET_PX;
/** Width of the dB label column, sized for "-48" in the 11px label font. */
const DB_LABEL_COLUMN_PX = 20;
/** Horizontal grid lines start here, leaving the dB labels clear of every line. */
const GRID_GUTTER_PX = SCREEN_INSET_PX + DB_LABEL_COLUMN_PX + SCREEN_INSET_PX;

type Canvas2D = CanvasRenderingContext2D;

type ScreenPlot = { width: number; height: number; plotHeight: number };

type Spectrum = { bins: Float32Array<ArrayBuffer>; sampleRate: number; maxFreq: number };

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
const drawLabels = (ctx: Canvas2D, plot: ScreenPlot, maxFreq: number): void => {
    ctx.globalAlpha = 1;
    ctx.fillStyle = screenColor.label();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    let previousLineY: number | null = null;
    for (const db of DB_MARKS) {
        const lineY = Math.round(dbToY(db, plot.plotHeight)) + 0.5;
        const top = lineY - LABEL_LINE_PX / 2;
        const bottom = lineY + LABEL_LINE_PX / 2;
        const tooCloseToPrevious = previousLineY !== null && Math.abs(lineY - previousLineY) < LABEL_LINE_PX;
        if (tooCloseToPrevious || top < 0 || bottom > plot.plotHeight) {
            continue;
        }
        ctx.fillText(`${db}`, SCREEN_INSET_PX, lineY);
        previousLineY = lineY;
    }

    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'center';
    for (const freq of FREQ_LABEL_MARKS) {
        const x = freqToLogX(freq, plot.width, maxFreq);
        const label = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
        ctx.fillText(label, x, plot.height - SCREEN_INSET_PX);
    }
    ctx.textAlign = 'left';
};

const clampSpectrumDb = (rawDb: number): number => {
    if (Number.isNaN(rawDb)) {
        return LIVE_ANALYSER_FLOOR_DB;
    }
    return Math.max(LIVE_ANALYSER_FLOOR_DB, rawDb);
};

/**
 * Anchors the left edge at 20 Hz only when two non-DC bins straddle it;
 * never extrapolates from DC bin 0 on coarser FFTs.
 */
const interpolateMinDisplayDb = (bins: Float32Array<ArrayBuffer>, hzPerBin: number): number | null => {
    const lowBin = Math.floor(MIN_DISPLAY_HZ / hzPerBin);
    if (lowBin < 1 || lowBin + 1 >= bins.length || lowBin * hzPerBin >= MIN_DISPLAY_HZ) {
        return null;
    }
    const low = bins[lowBin];
    const high = bins[lowBin + 1];
    if (low === undefined || high === undefined) {
        return null;
    }
    const lowDb = clampSpectrumDb(low);
    const highDb = clampSpectrumDb(high);
    const fraction = (MIN_DISPLAY_HZ - lowBin * hzPerBin) / hzPerBin;
    return lowDb + fraction * (highDb - lowDb);
};

/** Builds the tilted spectrum path once and strokes it wide then sharp. */
const drawTrace = (ctx: Canvas2D, plot: ScreenPlot, spectrum: Spectrum, traceColor: string): void => {
    const binCount = spectrum.bins.length;
    if (binCount <= 1 || !Number.isFinite(spectrum.sampleRate) || spectrum.sampleRate <= 0) {
        return;
    }

    const hzPerBin = spectrum.sampleRate / 2 / binCount;
    let started = false;

    const plotPoint = (freq: number, rawDb: number): void => {
        const x = freqToLogX(freq, plot.width, spectrum.maxFreq);
        const db = clampSpectrumDb(rawDb);
        // Perceptual tilt: +3dB/octave above 1kHz
        const tiltedDb = db === LIVE_ANALYSER_FLOOR_DB ? db : db + 3 * Math.log2(Math.max(1, freq / 1000));
        const y = dbToY(tiltedDb, plot.plotHeight);

        if (!started) {
            ctx.moveTo(x, y);
            started = true;
        } else {
            ctx.lineTo(x, y);
        }
    };

    ctx.beginPath();
    const startDb = interpolateMinDisplayDb(spectrum.bins, hzPerBin);
    if (startDb !== null) {
        plotPoint(MIN_DISPLAY_HZ, startDb);
    }

    for (let index = 1; index < binCount; index++) {
        const freq = index * hzPerBin;
        if (freq < MIN_DISPLAY_HZ || freq > MAX_DISPLAY_HZ) {
            continue;
        }
        const value = spectrum.bins[index];
        if (value === undefined) {
            continue;
        }
        plotPoint(freq, value);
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
        const plot: ScreenPlot = { width, height, plotHeight: height - LABEL_STRIP_PX };
        // Made once per effect; draw() refills it and reallocates bins only if frequencyBinCount changes.
        const spectrum: Spectrum = { bins: new Float32Array(0), sampleRate: 0, maxFreq: 0 };
        const labelFont = screenLabelFont();

        let rafId = 0;

        const draw = (): void => {
            let analyser = getMasterSpectrumAnalyser();
            if (trackId) {
                analyser = getTrackSpectrumAnalyser(trackId) ?? analyser;
            }

            const fftSize = analyser.frequencyBinCount;
            if (spectrum.bins.length !== fftSize) {
                spectrum.bins = new Float32Array(fftSize);
            }
            analyser.getFloatFrequencyData(spectrum.bins);

            spectrum.sampleRate = getAudioSampleRate();
            spectrum.maxFreq = Math.min(22_000, spectrum.sampleRate / 2);

            ctx.globalAlpha = 1;
            ctx.fillStyle = screenColor.bed();
            ctx.fillRect(0, 0, width, height);

            drawGrid(ctx, plot.width, plot.plotHeight, spectrum.maxFreq);

            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, plot.width, plot.plotHeight);
            ctx.clip();
            drawTrace(ctx, plot, spectrum, color ?? screenColor.trace());
            ctx.restore();

            ctx.font = labelFont;
            drawLabels(ctx, plot, spectrum.maxFreq);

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
