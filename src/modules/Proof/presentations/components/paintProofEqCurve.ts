import { canvasFont } from '#/utils/UI/canvasFont';

import { type ProofPatch } from '../../models/ProofPatch';

import {
    BAND_COLORS,
    CHANNEL_INDICATORS,
    MAX_FREQ,
    MIN_FREQ,
    bandDotDb,
    bandUsesGain,
    eqBandMag,
    freqToX,
    gainToY,
} from './proofEqCurveMath';

const NUM_POINTS = 200;
const FREQUENCY_GRID = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
const DB_GRID = [-12, -6, 0, 6, 12];
const FREQUENCY_LABELS = [100, 1000, 10000];

type CurveData = {
    freqs: number[];
    bandMags: number[][];
    sumMag: number[];
};

function buildCurveData(patch: ProofPatch): CurveData {
    const freqs = Array.from(
        { length: NUM_POINTS },
        (_, i) => MIN_FREQ * (MAX_FREQ / MIN_FREQ) ** (i / (NUM_POINTS - 1))
    );
    const bandMags: number[][] = patch.eqBands.map(() => Array.from({ length: NUM_POINTS }, () => 0));
    const sumMag: number[] = Array.from({ length: NUM_POINTS }, () => 0);

    for (const [b, band] of patch.eqBands.entries()) {
        if (!band.enabled) {
            continue;
        }
        const mags = bandMags[b];
        if (mags === undefined) {
            continue;
        }
        // Peak/shelf use gain; HP/LP ignore it and draw their rolloff instead.
        for (let i = 0; i < NUM_POINTS; i += 1) {
            const freq = freqs[i];
            if (freq === undefined) {
                continue;
            }
            const mag = eqBandMag({ type: band.type, f: freq, fc: band.freq, gainDb: band.gain, Q: band.q });
            mags[i] = mag;
            sumMag[i] = (sumMag[i] ?? 0) + mag;
        }
    }

    return { freqs, bandMags, sumMag };
}

function paintBackground(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    // Background — deep gradient
    const bgGrad = ctx.createLinearGradient(0, 0, 0, height);
    bgGrad.addColorStop(0, '#100f14');
    bgGrad.addColorStop(0.5, '#0a090e');
    bgGrad.addColorStop(1, '#07060a');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, width, height);
}

function paintGrid(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    // Grid — subtle
    ctx.lineWidth = 0.5;
    // Frequency grid
    for (const freq of FREQUENCY_GRID) {
        const x = freqToX(freq, width);
        ctx.strokeStyle = freq === 1000 ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.03)';
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
    }
    // dB grid
    for (const db of DB_GRID) {
        const y = gainToY(db, height);
        ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.035)';
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
    }
    // Zero line
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    const zeroY = gainToY(0, height);
    ctx.beginPath();
    ctx.moveTo(0, zeroY);
    ctx.lineTo(width, zeroY);
    ctx.stroke();
}

function paintFrequencyLabels(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    // Frequency labels
    ctx.fillStyle = 'rgba(255,255,255,0.22)';
    ctx.font = canvasFont({ family: 'sans', sizePx: 7 });
    ctx.textAlign = 'center';
    for (const freq of FREQUENCY_LABELS) {
        const x = freqToX(freq, width);
        ctx.fillText(freq >= 1000 ? `${freq / 1000}k` : `${freq}`, x, height - 3);
    }
}

type PaintSurface = { ctx: CanvasRenderingContext2D; width: number; height: number };

function paintBandFills(surface: PaintSurface, patch: ProofPatch, data: CurveData): void {
    const { ctx, width, height } = surface;
    const zeroY = gainToY(0, height);

    // Draw per-band filled curves (subtle)
    for (const [b, band] of patch.eqBands.entries()) {
        // Peak/shelf at unity gain contribute nothing; HP/LP always shape the curve.
        const flat = bandUsesGain(band.type) && Math.abs(band.gain) < 0.01;
        if (!band.enabled || flat) {
            continue;
        }
        const mags = data.bandMags[b];
        if (mags === undefined) {
            continue;
        }

        ctx.beginPath();
        ctx.moveTo(freqToX(data.freqs[0] ?? MIN_FREQ, width), zeroY);
        for (let i = 0; i < NUM_POINTS; i += 1) {
            const freq = data.freqs[i];
            if (freq === undefined) {
                continue;
            }
            ctx.lineTo(freqToX(freq, width), gainToY(mags[i] ?? 0, height));
        }
        ctx.lineTo(freqToX(data.freqs[NUM_POINTS - 1] ?? MAX_FREQ, width), zeroY);
        ctx.closePath();
        ctx.fillStyle = `${BAND_COLORS[b] ?? '#6BAACE'}1a`;
        ctx.fill();
    }
}

function paintCombinedCurve(surface: PaintSurface, data: CurveData): void {
    const { ctx, width, height } = surface;

    // Draw combined curve — glow pass
    ctx.beginPath();
    for (let i = 0; i < NUM_POINTS; i += 1) {
        const freq = data.freqs[i];
        if (freq === undefined) {
            continue;
        }
        const x = freqToX(freq, width);
        const y = gainToY(data.sumMag[i] ?? 0, height);
        if (i === 0) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
    }
    ctx.save();
    ctx.shadowColor = 'rgba(200,200,255,0.5)';
    ctx.shadowBlur = 8;
    ctx.strokeStyle = 'rgba(230,230,255,0.8)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();

    // Draw combined curve — crisp pass
    ctx.strokeStyle = 'rgba(240,240,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
}

function paintBandDots(surface: PaintSurface, patch: ProofPatch): void {
    const { ctx, width, height } = surface;

    // Draw band dots
    for (const [b, band] of patch.eqBands.entries()) {
        const x = freqToX(band.freq, width);
        const y = gainToY(bandDotDb(band), height);
        const color = BAND_COLORS[b] ?? '#6BAACE';

        // Dot — glow
        if (band.enabled) {
            ctx.save();
            ctx.shadowColor = color;
            ctx.shadowBlur = 10;
            ctx.beginPath();
            ctx.arc(x, y, 5, 0, Math.PI * 2);
            ctx.fillStyle = color;
            ctx.fill();
            ctx.restore();
        } else {
            ctx.beginPath();
            ctx.arc(x, y, 3, 0, Math.PI * 2);
            ctx.fillStyle = `${color}40`;
            ctx.fill();
        }
        ctx.strokeStyle = band.enabled ? 'rgba(255,255,255,0.85)' : 'transparent';
        ctx.lineWidth = 1;
        ctx.stroke();

        // M/S indicator
        const chLabel = CHANNEL_INDICATORS[band.channel];
        if (chLabel) {
            ctx.fillStyle = color;
            ctx.font = canvasFont({ family: 'sans', sizePx: 6 });
            ctx.textAlign = 'center';
            ctx.fillText(chLabel, x, y - 8);
        }
    }
}

export function paintProofEqCurve(
    ctx: CanvasRenderingContext2D,
    patch: ProofPatch,
    width: number,
    height: number
): void {
    paintBackground(ctx, width, height);
    paintGrid(ctx, width, height);
    paintFrequencyLabels(ctx, width, height);

    const surface: PaintSurface = { ctx, width, height };
    const data = buildCurveData(patch);
    paintBandFills(surface, patch, data);
    paintCombinedCurve(surface, data);
    paintBandDots(surface, patch);
}
