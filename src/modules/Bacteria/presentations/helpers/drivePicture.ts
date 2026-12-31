import { BACTERIA_DRIVE_CURVE_SPAN, type BacteriaBand, type BacteriaDistortionMode } from '../../models/BacteriaPatch';

import {
    ASYMMETRY_FLOOR,
    ASYMMETRY_WEIGHT,
    DRIVE_GAIN_PER_STEP,
    MAX_BIT_DEPTH,
    TUBE_BIAS_SCALE,
    TUBE_SATURATION_SHARE,
} from './bacteriaEngineConstants';
import { drawnCurveShaper } from './driveCurveLevels';
import { acrossWith, clampTo, linePath, type PictureInput, type PictureShape } from './picturePath';

type Shaper = (driven: number, band: BacteriaBand) => number;

const softClip: Shaper = (driven) => Math.tanh(driven);

const foldback: Shaper = (driven, band) => {
    const threshold = Math.max(band.foldbackThreshold, 0.01);
    if (Math.abs(driven) <= threshold) {
        return driven;
    }
    return Math.sign(driven) * 2 * threshold - driven;
};

const bitcrush: Shaper = (driven, band) => {
    const levels = 2 ** clampTo(Math.floor(band.bitDepth), 1, MAX_BIT_DEPTH);
    // The engine rounds halves away from zero.
    return (Math.sign(driven) * Math.round(Math.abs(driven) * levels)) / levels;
};

const tube: Shaper = (driven, band) => {
    const biased = driven + band.tubeBias * TUBE_BIAS_SCALE;
    const saturated = Math.sign(biased) * (1 - Math.exp(-Math.abs(biased)));
    return saturated * TUBE_SATURATION_SHARE + Math.tanh(biased) * (1 - TUBE_SATURATION_SHARE);
};

// Breakdown plays Soft clip, and so does Custom until a curve is drawn. Smudge blurs over time and then
// soft clips, so a held signal gets the Soft clip curve.
const SHAPERS: Record<BacteriaDistortionMode, Shaper> = {
    'soft-clip': softClip,
    'hard-clip': (driven) => clampTo(driven, -1, 1),
    foldback,
    wavefold: (driven) => Math.sin(driven * Math.PI),
    bitcrush,
    tube,
    breakdown: softClip,
    smudge: softClip,
    custom: softClip,
};

const driveGain = (band: BacteriaBand): number => 1 + Math.max(band.drive, 0) * DRIVE_GAIN_PER_STEP;

const playsDrawnCurve = (band: BacteriaBand): boolean => band.distortionMode === 'custom' && band.driveCurveDrawn;

const shaperFor = (band: BacteriaBand): Shaper => {
    if (playsDrawnCurve(band)) {
        return drawnCurveShaper(band);
    }
    return SHAPERS[band.distortionMode];
};

/**
 * Inputs where a curve turns too sharply for an even grid: Foldback's corners, Wavefold's crests and the
 * ends of a drawn curve.
 */
const turningInputs = (band: BacteriaBand): number[] => {
    const gain = driveGain(band);
    if (playsDrawnCurve(band)) {
        const end = BACTERIA_DRIVE_CURVE_SPAN / gain;
        return [-end, end];
    }
    if (band.distortionMode === 'foldback') {
        const corner = Math.max(band.foldbackThreshold, 0.01) / gain;
        return [-corner, corner];
    }
    if (band.distortionMode === 'wavefold') {
        // The sine crests wherever the driven input is half a turn past a whole one.
        const crests = Array.from({ length: Math.floor(gain + 0.5) }, (_, index) => (index + 0.5) / gain);
        return crests.flatMap((crest) => [-crest, crest]);
    }
    return [];
};

const transfer = (band: BacteriaBand, shaper: Shaper, input: number): number => {
    const driven = input * driveGain(band);
    const shaped = shaper(driven, band);
    if (Math.abs(band.asymmetry) <= ASYMMETRY_FLOOR) {
        return shaped;
    }
    const lean = Math.sign(shaped) * band.asymmetry * ASYMMETRY_WEIGHT;
    return shaped * (1 + lean);
};

export const drawDrive = ({ band, width, height, size }: PictureInput): PictureShape[] => {
    const segments = size === 'large' ? 194 : 80;
    const turns = turningInputs(band).map((input) => (input + 1) / 2);
    const shaper = shaperFor(band);
    const outputs = acrossWith(segments, turns, width).map((t) => ({ t, value: transfer(band, shaper, t * 2 - 1) }));
    const top = Math.max(1e-6, ...outputs.map(({ value }) => Math.abs(value)));
    const middle = height / 2;

    const curve = outputs.map(({ t, value }) => ({ x: t * width, y: middle - (value / top) * middle * 0.96 }));
    const line: PictureShape = { role: 'line', d: linePath(curve) };
    if (size === 'tile') {
        return [line];
    }

    return [{ role: 'grid', d: `M0 ${middle}H${width}M${width / 2} 0V${height}` }, line];
};
