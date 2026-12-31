import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type BacteriaCrossoverMode } from '../../models/BacteriaPatch';

import { LANES_BOTTOM, LANES_TOP } from './signalPathLayout';

/** The engine runs at the context's rate; the curves are computed at this one. */
const SAMPLE_RATE = 48_000;
const CURVE_SEGMENTS = 140;
const CURVE_FLOOR_DB = 36;
export const CURVE_BASE_X = 60;
export const CURVE_PEAK_X = 178;
const LABEL_GAP = 13;
const TOP_LABEL_Y = LANES_TOP + 8;
const LOWEST_LABEL_Y = LANES_BOTTOM + 6;

const clampFrequency = (hz: number): number => Math.max(MIN_AUDIBLE_FREQ_HZ, Math.min(MAX_AUDIBLE_FREQ_HZ, hz));

/** The corners as the engine holds them after a load: written in order, a lower one pulls the earlier ones down. */
export const engineCrossovers = (frequencies: readonly number[]): number[] => {
    const ordered = frequencies.map(clampFrequency);
    for (let index = ordered.length - 2; index >= 0; index -= 1) {
        ordered[index] = Math.min(ordered[index] ?? MIN_AUDIBLE_FREQ_HZ, ordered[index + 1] ?? MAX_AUDIBLE_FREQ_HZ);
    }
    return ordered;
};

/** The range one of the corners on screen can move in: up to its neighbours, or the ends of hearing. */
export const crossoverStops = (corners: readonly number[], index: number): { lowest: number; highest: number } => ({
    lowest: corners[index - 1] ?? MIN_AUDIBLE_FREQ_HZ,
    highest: corners[index + 1] ?? MAX_AUDIBLE_FREQ_HZ,
});

export const stopAtNeighbours = (corners: readonly number[], index: number, hz: number): number => {
    const { lowest, highest } = crossoverStops(corners, index);
    return Math.max(lowest, Math.min(highest, Math.round(hz)));
};

/** Of the corners standing on one value, the one that is free to move that way. */
export const cornerTakenBy = (corners: readonly number[], index: number, direction: number): number => {
    const hz = corners[index] ?? MIN_AUDIBLE_FREQ_HZ;
    return direction > 0 ? corners.lastIndexOf(hz) : corners.indexOf(hz);
};

/** A step along the logarithmic scale that always changes the whole-hertz value. */
export const stepFrequency = (hz: number, direction: 1 | -1, stepsPerOctave: number): number => {
    const stepped = Math.round(hz * 2 ** (direction / stepsPerOctave));
    return clampFrequency(stepped === Math.round(hz) ? stepped + direction : stepped);
};

const DECADES = Math.log(MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ);
const positionOf = (hz: number): number => Math.log(hz / MIN_AUDIBLE_FREQ_HZ) / DECADES;
const frequencyAt = (position: number): number => MIN_AUDIBLE_FREQ_HZ * Math.exp(position * DECADES);

export const frequencyY = (hz: number): number => LANES_TOP + positionOf(hz) * (LANES_BOTTOM - LANES_TOP);

export const frequencyAtY = (y: number): number => {
    const position = (y - LANES_TOP) / (LANES_BOTTOM - LANES_TOP);
    return Math.round(frequencyAt(Math.max(0, Math.min(1, position))));
};

const warp = (hz: number): number => Math.tan((Math.PI * Math.min(hz, 23_900)) / SAMPLE_RATE);

type Split = {
    bandCount: number;
    frequencies: readonly number[];
    slope: number;
    crossoverType: BacteriaCrossoverMode;
};

/** How much of a frequency one corner passes below it; the rest goes above. */
function lowShare(hz: number, corner: number, split: Split): number {
    const order = 2 * (Math.max(0, Math.min(3, split.slope)) + 1);
    const butterworth = 1 / (1 + (warp(hz) / warp(corner)) ** order);
    // Linear phase plays the squared magnitude and gives the band above the exact remainder.
    return split.crossoverType === 'linear-phase' ? butterworth ** 2 : butterworth;
}

export const bandShare = (split: Split, band: number, hz: number): number => {
    let share = 1;
    for (const [index, corner] of split.frequencies.slice(0, split.bandCount - 1).entries()) {
        if (index < band) {
            share *= 1 - lowShare(hz, corner, split);
        }
        if (index === band) {
            share *= lowShare(hz, corner, split);
        }
    }
    return share;
};

/** One band's share over the spectrum, 20 Hz at the top, standing out to the right of the base line. */
export const crossoverCurve = (split: Split, band: number): string => {
    const points = Array.from({ length: CURVE_SEGMENTS + 1 }, (_, step) => {
        const hz = frequencyAt(step / CURVE_SEGMENTS);
        const down = Math.min(CURVE_FLOOR_DB, -20 * Math.log10(Math.max(bandShare(split, band, hz), 1e-9)));
        const x = CURVE_PEAK_X - (down / CURVE_FLOOR_DB) * (CURVE_PEAK_X - CURVE_BASE_X);
        return `${x.toFixed(1)} ${frequencyY(hz).toFixed(1)}`;
    });
    return `M${points.join('L')}`;
};

/** The middle of the range a band covers, where its strand leaves the crossover. */
export const bandCentreY = (frequencies: readonly number[], bandCount: number, band: number): number => {
    const low = band > 0 ? (frequencies[band - 1] ?? MIN_AUDIBLE_FREQ_HZ) : MIN_AUDIBLE_FREQ_HZ;
    const high = band < bandCount - 1 ? (frequencies[band] ?? MAX_AUDIBLE_FREQ_HZ) : MAX_AUDIBLE_FREQ_HZ;
    return frequencyY(Math.sqrt(low * high));
};

export const shortFrequency = (hz: number): string =>
    hz >= 1000 ? `${Number((hz / 1000).toFixed(1))}k` : String(Math.round(hz));

export const spokenFrequency = (hz: number): string =>
    hz >= 1000 ? `${Number((hz / 1000).toFixed(2))} kHz` : `${Math.round(hz)} Hz`;

/** Baselines for the corner labels, at least a line apart and inside the box. */
export const frequencyLabelRows = (corners: readonly number[]): number[] => {
    const rows: number[] = [];
    let above = TOP_LABEL_Y;
    for (const corner of corners) {
        above = Math.max(above + LABEL_GAP, frequencyY(corner) + 4);
        rows.push(above);
    }

    let below = LOWEST_LABEL_Y + LABEL_GAP;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
        below = Math.min(below - LABEL_GAP, rows[index] ?? below);
        rows[index] = below;
    }
    return rows;
};
