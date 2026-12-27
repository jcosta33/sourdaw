/**
 * The bars of the master display: where each stands in the band over the track column, which part of
 * the spectrum it shows and how high it is. Positions are CSS pixels from the band's left edge.
 */

export const MASTER_BARS_LEFT = 12;
export const MASTER_BAR_WIDTH = 2;

const BAR_PITCH = 3;
const MAX_BARS = 51;
/** How far the last bar stays clear of the first key that always shows. */
const KEY_CLEARANCE = 8;
const LOWEST_HZ = 30;
const HIGHEST_HZ = 18_000;
const MAX_HEIGHT = 34;
/** The part of the band over the bars, which the name stands in. */
const HEIGHT_OVER_BARS = 28;
const LEAST_ROOM = 6;
/** A bar with nothing in it is still this high. */
const LEAST_BAR_HEIGHT = 1.5;
const FULL_LEVEL = 255;

export type MasterBar = { x: number; lowHz: number; highHz: number };

/** How high the bars may be in a band of this height, or `null` where they have no room. */
export function getMasterBarRoom(bandHeight: number): number | null {
    const room = Math.min(MAX_HEIGHT, bandHeight - HEIGHT_OVER_BARS);
    return room < LEAST_ROOM ? null : room;
}

/** Where a key stands in the band. */
export type MasterKeyBox = { left: number; top: number; height: number };

type BarKeys = {
    /** The bars always end before the automation key. */
    automationKeyLeft: number;
    /** The options key while it is in sight, else `null`. */
    optionsKey: MasterKeyBox | null;
    /** Where the room of the bars starts, from the top of the band. */
    barsTop: number;
};

/** The left edge the bars stay clear of. The options key moves it only where it reaches into their room. */
export function getMasterBarsKeyLeft({ automationKeyLeft, optionsKey, barsTop }: BarKeys): number {
    if (optionsKey === null || optionsKey.top + optionsKey.height <= barsTop) {
        return automationKeyLeft;
    }
    return Math.min(automationKeyLeft, optionsKey.left);
}

/** As many bars as end clear of the key at `keyLeft`; with fewer than the most they still span the range. */
export function getMasterBars(keyLeft: number): readonly MasterBar[] {
    const lastLeft = keyLeft - KEY_CLEARANCE - MASTER_BAR_WIDTH;
    const fitting = Math.floor((lastLeft - MASTER_BARS_LEFT) / BAR_PITCH) + 1;
    const count = Math.max(0, Math.min(MAX_BARS, fitting));
    const edge = (index: number): number => LOWEST_HZ * (HIGHEST_HZ / LOWEST_HZ) ** (index / count);

    return Array.from({ length: count }, (_, index) => ({
        x: MASTER_BARS_LEFT + index * BAR_PITCH,
        lowHz: edge(index),
        highHz: edge(index + 1),
    }));
}

/**
 * From 0 to 1: the highest bin of an analyser's spectrum inside the bar's range. A range between two
 * bins reads between them, at its own middle. A range over the Nyquist frequency is empty.
 */
export function getMasterBarLevel(bar: MasterBar, spectrum: Uint8Array, sampleRate: number): number {
    const nyquist = sampleRate / 2;
    if (bar.lowHz >= nyquist) {
        return 0;
    }

    const binWidth = nyquist / spectrum.length;
    const lastBin = spectrum.length - 1;
    const first = Math.ceil(bar.lowHz / binWidth);
    const end = Math.min(Math.ceil(bar.highHz / binWidth), spectrum.length);

    if (first < end) {
        let highest = 0;
        for (let bin = first; bin < end; bin += 1) {
            highest = Math.max(highest, spectrum[bin] ?? 0);
        }
        return highest / FULL_LEVEL;
    }

    const position = Math.min(Math.sqrt(bar.lowHz * bar.highHz) / binWidth, lastBin);
    const below = Math.floor(position);
    const share = position - below;
    const lower = spectrum[below] ?? 0;
    const upper = spectrum[Math.min(below + 1, lastBin)] ?? 0;
    return (lower + (upper - lower) * share) / FULL_LEVEL;
}

/** A bar's height in whole device pixels. */
export function getMasterBarPixelHeight(level: number, room: number, devicePixelRatio: number): number {
    const least = Math.ceil(LEAST_BAR_HEIGHT * devicePixelRatio);
    const most = Math.round(room * devicePixelRatio);
    return Math.min(most, Math.max(least, Math.round(level * room * devicePixelRatio)));
}
