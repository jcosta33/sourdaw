import { type BacteriaBand, type BacteriaFilterMode } from '../../models/BacteriaPatch';

import { COMB_BUFFER_SECONDS, PICTURE_SAMPLE_RATE, SVF_RESONANCE_SCALE } from './bacteriaEngineConstants';
import { across, clampTo, linePath, type PictureInput, type PictureShape } from './picturePath';

const LOW_HZ = 20;
const HIGH_HZ = 20_000;
const TOP_DB = 18;
const RANGE_DB = 54;
const TOOTH_SAMPLES = 3;

const hzAt = (t: number): number => LOW_HZ * (HIGH_HZ / LOW_HZ) ** t;

/** Where a frequency stands on the picture's axis, from 0 at 20 Hz to 1 at 20 kHz. */
export const filterAxisPosition = (hz: number): number => Math.log(hz / LOW_HZ) / Math.log(HIGH_HZ / LOW_HZ);

// Numerator of each response over the shared denominator, at `w` times the cutoff.
const NUMERATORS: Record<Exclude<BacteriaFilterMode, 'comb'>, (w: number) => number> = {
    lowpass: () => 1,
    highpass: (w) => w * w,
    bandpass: (w) => w,
    notch: (w) => Math.abs(1 - w * w),
    formant: (w) => 2 * w,
};

type CurvePoint = { t: number; index: number; segments: number };

const combGain = (band: BacteriaBand, { t, index, segments }: CurvePoint): number => {
    const cutoff = clampTo(band.filterCutoff, LOW_HZ, HIGH_HZ);
    const longest = Math.floor(PICTURE_SAMPLE_RATE * COMB_BUFFER_SECONDS) - 1;
    const delay = clampTo(Math.floor(PICTURE_SAMPLE_RATE / cutoff), 1, longest);
    const feedback = clampTo(band.filterResonance, 0, 1);

    // Teeth closer together than the points can follow are drawn between their true peak and trough.
    const step = hzAt(t + 1 / segments) - hzAt(t);
    if (step * 4 > PICTURE_SAMPLE_RATE / delay) {
        const isTrough = Math.floor(index / TOOTH_SAMPLES) % 2 === 1;
        const sign = isTrough ? 1 : -1;
        return 1 / Math.max(1 + sign * feedback, 1e-9);
    }

    const phase = (2 * Math.PI * hzAt(t) * delay) / PICTURE_SAMPLE_RATE;
    return 1 / Math.max(Math.hypot(1 - feedback * Math.cos(phase), feedback * Math.sin(phase)), 1e-9);
};

const gainAt = (band: BacteriaBand, point: CurvePoint): number => {
    if (band.filterMode === 'comb') {
        return combGain(band, point);
    }

    const warp = (hz: number): number => Math.tan((Math.PI * hz) / PICTURE_SAMPLE_RATE);
    const w = warp(hzAt(point.t)) / warp(clampTo(band.filterCutoff, LOW_HZ, HIGH_HZ));
    const damping = 2 - 2 * clampTo(band.filterResonance, 0, 1) * SVF_RESONANCE_SCALE;
    return NUMERATORS[band.filterMode](w) / Math.hypot(1 - w * w, damping * w);
};

type Grid = { width: number; segments: number };

/**
 * Where the response is read. A null or a peak at the cutoff can be narrower than the grid, so the cutoff
 * is always read. The Comb's teeth are drawn by their place in the grid, which stays even.
 */
const positionsFor = (band: BacteriaBand, { width, segments }: Grid): number[] => {
    const grid = across(segments);
    if (band.filterMode === 'comb') {
        return grid;
    }
    const cutoff = filterAxisPosition(clampTo(band.filterCutoff, LOW_HZ, HIGH_HZ));
    // A grid point that would print on top of the cutoff's gives way to it.
    const others = grid.filter((t) => Math.abs(t - cutoff) * width >= 0.1);
    return [...others, cutoff].sort((first, second) => first - second);
};

export const drawFilter = ({ band, width, height, size }: PictureInput): PictureShape[] => {
    const yOfDb = (db: number): number => clampTo((height * (TOP_DB - db)) / RANGE_DB, 0, height);
    const segments = size === 'large' ? 194 : 80;

    const curve = positionsFor(band, { width, segments }).map((t, index) => {
        const gain = gainAt(band, { t, index, segments });
        return { x: t * width, y: yOfDb(20 * Math.log10(Math.max(gain, 1e-6))) };
    });
    const d = linePath(curve);
    const shapes: PictureShape[] = [
        { role: 'area', d: `${d}V${height}H0Z` },
        { role: 'line', d },
    ];
    if (size === 'tile') {
        return shapes;
    }

    const decades = [100, 1000, 10_000].map((hz) => `M${(filterAxisPosition(hz) * width).toFixed(1)} 0V${height}`);
    const grid: PictureShape = { role: 'grid', d: `${decades.join('')}M0 ${yOfDb(0).toFixed(1)}H${width}` };
    return [grid, ...shapes];
};
