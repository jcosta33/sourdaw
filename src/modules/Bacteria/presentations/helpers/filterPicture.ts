import { type BacteriaBand, type BacteriaFilterMode } from '../../models/BacteriaPatch';

import { COMB_BUFFER_SECONDS, PICTURE_SAMPLE_RATE, SVF_RESONANCE_SCALE } from './bacteriaEngineConstants';
import { across, acrossWith, clampTo, linePath, type PictureInput, type PictureShape } from './picturePath';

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

type Grid = { width: number; segments: number };

type Reading = { t: number; gain: number };

/**
 * The Comb read at each tooth's peak and trough while the grid can follow the teeth, and past that
 * alternating between the two heights.
 */
const combReadings = (band: BacteriaBand, { width, segments }: Grid): Reading[] => {
    const cutoff = clampTo(band.filterCutoff, LOW_HZ, HIGH_HZ);
    const longest = Math.floor(PICTURE_SAMPLE_RATE * COMB_BUFFER_SECONDS) - 1;
    const delay = clampTo(Math.floor(PICTURE_SAMPLE_RATE / cutoff), 1, longest);
    const feedback = clampTo(band.filterResonance, 0, 1);
    // From a peak to the trough after it.
    const halfTooth = PICTURE_SAMPLE_RATE / delay / 2;
    const gainAt = (hz: number): number => {
        const phase = (Math.PI * hz) / halfTooth;
        return 1 / Math.max(Math.hypot(1 - feedback * Math.cos(phase), feedback * Math.sin(phase)), 1e-9);
    };

    // Past here a tooth spans fewer than four grid steps. The change falls on a trough, an odd number of
    // half teeth, so no tooth is cut short.
    const crowdedHz = halfTooth / (2 * (hzAt(1 / segments) / LOW_HZ - 1));
    const halfTeeth = Math.ceil(crowdedHz / halfTooth);
    const singles = halfTeeth % 2 === 0 ? halfTeeth + 1 : halfTeeth;
    const changeAt = filterAxisPosition(singles * halfTooth);
    const turns = Array.from({ length: singles }, (_, index) => filterAxisPosition((index + 1) * halfTooth));
    const apart = acrossWith(segments, turns, width)
        .filter((t) => t <= changeAt)
        .map((t) => ({ t, gain: gainAt(hzAt(t)) }));

    const peak = gainAt(0);
    const trough = gainAt(halfTooth);
    const crowded = across(segments)
        .filter((t) => (t - changeAt) * width >= 0.1)
        .map((t, index) => ({ t, gain: Math.floor(index / TOOTH_SAMPLES) % 2 === 0 ? peak : trough }));
    return [...apart, ...crowded];
};

/** The response where it is read: on an even grid, and wherever something narrower than the grid stands. */
const readingsOf = (band: BacteriaBand, grid: Grid): Reading[] => {
    const mode = band.filterMode;
    if (mode === 'comb') {
        return combReadings(band, grid);
    }

    const cutoff = clampTo(band.filterCutoff, LOW_HZ, HIGH_HZ);
    const damping = 2 - 2 * clampTo(band.filterResonance, 0, 1) * SVF_RESONANCE_SCALE;
    const warp = (hz: number): number => Math.tan((Math.PI * hz) / PICTURE_SAMPLE_RATE);

    // A null or a peak at the cutoff can be narrower than the grid.
    return acrossWith(grid.segments, [filterAxisPosition(cutoff)], grid.width).map((t) => {
        const w = warp(hzAt(t)) / warp(cutoff);
        return { t, gain: NUMERATORS[mode](w) / Math.hypot(1 - w * w, damping * w) };
    });
};

export const drawFilter = ({ band, width, height, size }: PictureInput): PictureShape[] => {
    const yOfDb = (db: number): number => clampTo((height * (TOP_DB - db)) / RANGE_DB, 0, height);
    const segments = size === 'large' ? 194 : 80;

    const curve = readingsOf(band, { width, segments }).map(({ t, gain }) => ({
        x: t * width,
        y: yOfDb(20 * Math.log10(Math.max(gain, 1e-6))),
    }));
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
