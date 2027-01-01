import { type ProofPatch } from '../../models/ProofPatch';

export const PROOF_EXCITER_BAND_NAMES = ['Sub', 'Low-Mid', 'Hi-Mid', 'High'] as const;
export const PROOF_EXCITER_HARMONICS = [2, 3, 4, 5, 6, 7, 8] as const;

const DFT_SAMPLES = 256;
const SINE_PEAK_MINUS_6DB = 0.5;

type SaturateSampleInput = {
    satType: number;
    sample: number;
    drive: number;
};

/** Exact sample-level saturation laws matching `crates/daw-dsp/src/proof/exciter.rs`. */
export function saturateProofExciterSample({ satType, sample, drive }: SaturateSampleInput): number {
    const driveAmount = 1 + drive * 3;
    if (satType === 0) {
        const bias = 0.15 * drive;
        return Math.tanh(driveAmount * (sample + bias)) - Math.tanh(driveAmount * bias);
    }
    if (satType === 1) {
        const asym = 0.3 * drive;
        const posDrive = driveAmount * (1 + asym);
        const negDrive = driveAmount * (1 - asym * 0.5);
        if (sample >= 0) {
            return Math.tanh(posDrive * sample) / Math.max(posDrive, 0.01);
        }
        return Math.tanh(negDrive * sample) / Math.max(negDrive, 0.01);
    }
    if (satType === 2) {
        const knee = 0.3 - 0.2 * drive;
        const x = sample * driveAmount;
        const threshold = 1 - knee;
        if (Math.abs(x) < threshold) {
            return x / Math.max(driveAmount, 0.01);
        }
        const excess = Math.abs(x) - threshold;
        const kneeRegion = excess / (knee + 1e-6);
        const rawShape = 2 * kneeRegion - kneeRegion * kneeRegion;
        const shape = Number.isNaN(rawShape) ? 0 : Math.min(1, Math.max(0, rawShape));
        const clipped = threshold + knee * shape;
        return (clipped * Math.sign(x)) / Math.max(driveAmount, 0.01);
    }
    const bias = 0.05;
    return Math.tanh(driveAmount * 0.5 * (sample + bias)) - Math.tanh(driveAmount * 0.5 * bias);
}

type HarmonicDbInput = {
    satType: number;
    drive: number;
    blend: number;
    harmonic: number;
};

/** 256-sample DFT level (dB relative to a -6 dB fundamental) of one harmonic after saturation and blend. */
export function computeProofExciterHarmonicDb({ satType, drive, blend, harmonic }: HarmonicDbInput): number {
    let re = 0;
    let im = 0;
    for (let i = 0; i < DFT_SAMPLES; i += 1) {
        const phase = (2 * Math.PI * i) / DFT_SAMPLES;
        const saturated = saturateProofExciterSample({
            satType,
            sample: SINE_PEAK_MINUS_6DB * Math.sin(phase),
            drive,
        });
        const value = saturated * blend;
        re += value * Math.cos(harmonic * phase);
        im += value * Math.sin(harmonic * phase);
    }
    const magnitude = (Math.hypot(re, im) * 2) / DFT_SAMPLES / SINE_PEAK_MINUS_6DB;
    return 20 * Math.log10(magnitude + 1e-9);
}

export type ActiveExciterBandHarmonics = {
    bandIndex: number;
    bandName: (typeof PROOF_EXCITER_BAND_NAMES)[number];
    harmonicsDb: number[];
};

export function computeProofExciterHarmonics(bands: ProofPatch['excBands']): ActiveExciterBandHarmonics[] {
    const active: ActiveExciterBandHarmonics[] = [];
    for (let bandIndex = 0; bandIndex < bands.length; bandIndex += 1) {
        const band = bands[bandIndex];
        const bandName = PROOF_EXCITER_BAND_NAMES[bandIndex];
        if (!band || !band.enabled || !bandName) {
            continue;
        }
        const harmonicsDb = PROOF_EXCITER_HARMONICS.map((harmonic) =>
            computeProofExciterHarmonicDb({
                satType: band.type,
                drive: band.drive,
                blend: band.blend,
                harmonic,
            })
        );
        active.push({ bandIndex, bandName, harmonicsDb });
    }
    return active;
}
