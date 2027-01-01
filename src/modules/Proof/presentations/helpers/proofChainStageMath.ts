import { type ProofPatch } from '../../models/ProofPatch';
import { bandUsesGain, eqBandMag } from '../components/proofEqCurveMath';

export const PROOF_BAND_COLORS = [
    'var(--proof-b0)',
    'var(--proof-b1)',
    'var(--proof-b2)',
    'var(--proof-b3)',
] as const;

export const PROOF_STAGE_WIDTH = 156;
export const PROOF_STAGE_HEIGHT = 136;

export type TapPeakPair = {
    peakL: number;
    peakR: number;
};

export function formatSignedDb(value: number, options?: { showPlus?: boolean }): string {
    if (!Number.isFinite(value) || value <= -100) {
        return '−∞';
    }
    const normalized = Math.abs(value) < 0.05 ? 0 : value;
    const prefix = options?.showPlus === true && normalized > 0.04 ? '+' : '';
    return `${prefix}${normalized.toFixed(1)}`.replaceAll('-', '−');
}

export function formatCrossoverLabel(hz: number): string {
    if (hz < 1000) {
        return String(Math.round(hz));
    }
    return `${Number((hz / 1000).toFixed(1))}k`;
}

export function formatPercentWidth(width: number): string {
    return `${Math.round(width * 100)}%`;
}

export function formatCorrelation(value: number): string {
    const safe = Number.isFinite(value) ? value : 0;
    const clamped = Math.max(-1, Math.min(1, safe));
    const prefix = clamped < 0 ? '−' : '+';
    return `${prefix}${Math.abs(clamped).toFixed(2)}`;
}

export function tapPeakFill(db: number): number {
    if (!Number.isFinite(db)) {
        return 0;
    }
    return Math.min(1, Math.max(0, (db + 60) / 60));
}

export function eqFreqToMiniX(freq: number): number {
    const clamped = Math.max(20, Math.min(20000, freq));
    return (PROOF_STAGE_WIDTH * Math.log10(clamped / 20)) / 3;
}

export type EqMiniBandVisual = {
    bandIndex: number;
    color: string;
    fillPath: string;
    dotX: number;
    dotY: number;
};

export type EqMiniCurveData = {
    gridTick: 4 | 12;
    gridTickTopY: number;
    gridTickBottomY: number;
    sumPath: string;
    bands: EqMiniBandVisual[];
};

const EQ_CURVE_SAMPLES = 157;

export function computeEqMiniCurve(eqBands: ProofPatch['eqBands']): EqMiniCurveData {
    const pastSix = eqBands.some((band) => band.enabled && bandUsesGain(band.type) && Math.abs(band.gain) > 6);
    const gridTick = pastSix ? 12 : 4;
    const yFromDb = (db: number): number => {
        if (pastSix) {
            return 58 - db * (56 / 18);
        }
        return 58 - db * 8;
    };

    const enabledBands: Array<{ band: ProofPatch['eqBands'][number]; bandIndex: number }> = [];
    for (let bandIndex = 0; bandIndex < eqBands.length; bandIndex += 1) {
        const band = eqBands[bandIndex];
        if (band && band.enabled) {
            enabledBands.push({ band, bandIndex });
        }
    }

    const sumAt = (freq: number): number => {
        let total = 0;
        for (const { band } of enabledBands) {
            total += eqBandMag({
                type: band.type,
                f: freq,
                fc: band.freq,
                gainDb: band.gain,
                Q: band.q,
            });
        }
        return total;
    };

    const sumCoords: string[] = [];
    for (let x = 0; x < EQ_CURVE_SAMPLES; x += 1) {
        const freq = 20 * 10 ** (x / 52);
        sumCoords.push(`${x} ${yFromDb(sumAt(freq)).toFixed(2)}`);
    }

    const bands: EqMiniBandVisual[] = enabledBands.map(({ band, bandIndex }) => {
        const color = PROOF_BAND_COLORS[bandIndex >> 1] ?? PROOF_BAND_COLORS[0];
        const hasFill = !bandUsesGain(band.type) || Math.abs(band.gain) >= 0.01;
        let fillPath = '';
        if (hasFill) {
            const bandCoords: string[] = [];
            for (let x = 0; x < EQ_CURVE_SAMPLES; x += 1) {
                const freq = 20 * 10 ** (x / 52);
                const mag = eqBandMag({
                    type: band.type,
                    f: freq,
                    fc: band.freq,
                    gainDb: band.gain,
                    Q: band.q,
                });
                bandCoords.push(`${x} ${yFromDb(mag).toFixed(2)}`);
            }
            fillPath = `M${bandCoords.join('L')}L156 58H0Z`;
        }
        return {
            bandIndex,
            color,
            fillPath,
            dotX: eqFreqToMiniX(band.freq),
            dotY: yFromDb(sumAt(band.freq)),
        };
    });

    return {
        gridTick,
        gridTickTopY: yFromDb(gridTick),
        gridTickBottomY: yFromDb(-gridTick),
        sumPath: `M${sumCoords.join('L')}`,
        bands,
    };
}

export function resolveDynGrForDisplay(
    dynGr: readonly number[],
    bypassed: boolean
): [number, number, number, number] {
    if (bypassed) {
        return [0, 0, 0, 0];
    }
    const readBand = (index: number): number => {
        const value = dynGr[index];
        if (value === undefined || !Number.isFinite(value)) {
            return 0;
        }
        return Math.abs(value);
    };
    return [readBand(0), readBand(1), readBand(2), readBand(3)];
}

export function dynReductionHeight(grDb: number): number {
    const safe = Number.isFinite(grDb) ? grDb : 0;
    const clamped = Math.min(20, Math.max(0, safe));
    return 92 * Math.sqrt(clamped / 20);
}

type ResolveLimiterTapsInput = {
    chainOrder: ProofPatch['chainOrder'];
    tapPeaks: readonly TapPeakPair[];
    inputGain: number;
};

export function resolveLimiterTaps({ chainOrder, tapPeaks, inputGain }: ResolveLimiterTapsInput): {
    before: TapPeakPair;
    after: TapPeakPair;
} {
    const limSlot = chainOrder.indexOf(4);
    const safeSlot = limSlot >= 0 ? limSlot : 4;
    const silence: TapPeakPair = { peakL: -100, peakR: -100 };
    const after = tapPeaks[safeSlot + 1] ?? silence;

    if (safeSlot === 0) {
        const rawInput = tapPeaks[0] ?? silence;
        const peakL = rawInput.peakL <= -100 ? -100 : rawInput.peakL + inputGain;
        const peakR = rawInput.peakR <= -100 ? -100 : rawInput.peakR + inputGain;
        return { before: { peakL, peakR }, after };
    }

    const before = tapPeaks[safeSlot] ?? silence;
    return { before, after };
}

export function limiterPeakY(db: number): number {
    if (!Number.isFinite(db) || db <= -13.3) {
        return 116;
    }
    return Math.min(112, Math.max(2, (6 - db) * 6));
}
