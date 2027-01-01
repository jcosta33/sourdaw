import { formatStepDecimals } from '#/components/daw/knobMath';

import { type BacteriaBand, type BacteriaRoutingMode } from '../../models/BacteriaPatch';

import { type BacteriaModuleId } from './drawModulePicture';

export const BOX_HEIGHT = 332;
export const LANES_TOP = 34;
export const LANES_BOTTOM = 322;
export const TILE_WIDTH = 49;
const TILE_HEIGHT = 34;
const STATION_COUNT = 9;
const SERIAL_END_INSET = 14;

/** The nine modules in the order the engine runs them. */
export const SIGNAL_MODULES = [
    { id: 'distortion', label: 'Drive', flag: 'distortionEnabled' },
    { id: 'filter', label: 'Filter', flag: 'filterEnabled' },
    { id: 'chorus', label: 'Chorus', flag: 'chorusEnabled' },
    { id: 'phaser', label: 'Phaser', flag: 'phaserEnabled' },
    { id: 'granular', label: 'Granular', flag: 'granularEnabled' },
    { id: 'spectral', label: 'Spectral', flag: 'spectralEnabled' },
    { id: 'freqShift', label: 'Shift', flag: 'freqShiftEnabled' },
    { id: 'lofi', label: 'Lo-Fi', flag: 'lofiEnabled' },
    { id: 'convolution', label: 'Body', flag: 'convolutionEnabled' },
] as const satisfies readonly { id: BacteriaModuleId; label: string; flag: keyof BacteriaBand }[];

export type SignalModuleId = (typeof SIGNAL_MODULES)[number]['id'];

/** The shared part colour of each band, set on its group. */
export const BAND_COLOUR_CLASS_NAMES = [
    '[--part-color:var(--color-part-yellow-green)]',
    '[--part-color:var(--color-part-mint)]',
    '[--part-color:var(--color-part-cyan)]',
    '[--part-color:var(--color-part-steel)]',
    '[--part-color:var(--color-part-lavender)]',
    '[--part-color:var(--color-part-peach)]',
] as const;

export type Lane = { top: number; middle: number; height: number };

export const laneOf = (laneCount: number, index: number): Lane => {
    const height = (LANES_BOTTOM - LANES_TOP) / laneCount;
    const top = LANES_TOP + height * index;
    return { top, middle: top + height / 2, height };
};

export const tileHeight = (lane: Lane): number => Math.min(TILE_HEIGHT, lane.height - 12);

/** The crossover takes the left of the box in Parallel only. */
const STATIONS: Readonly<Record<BacteriaRoutingMode, { first: number; margin: number; strandStart: number }>> = {
    serial: { first: 178, margin: 80, strandStart: 16 },
    parallel: { first: 346, margin: 56, strandStart: 238 },
    'mid-side': { first: 178, margin: 80, strandStart: 16 },
};

export const strandStart = (routing: BacteriaRoutingMode): number => STATIONS[routing].strandStart;

export const stationX = (routing: BacteriaRoutingMode, width: number, column: number): number => {
    const { first, margin } = STATIONS[routing];
    return first + ((width - margin - first) / (STATION_COUNT - 1)) * column;
};

/** The least width at which the nine tiles of a lane stand side by side without touching. */
export const narrowBelow = (routing: BacteriaRoutingMode): number => {
    const { first, margin } = STATIONS[routing];
    return first + margin + (STATION_COUNT - 1) * (TILE_WIDTH + 1);
};

export type LaneState = 'live' | 'muted' | 'off' | 'unused';

type Routed = { bands: readonly BacteriaBand[]; routing: BacteriaRoutingMode; bypassed: boolean };

function laneState(band: BacteriaBand, index: number, soloed: boolean, { routing, bypassed }: Routed): LaneState {
    if (routing === 'mid-side' && index > 1) {
        return 'unused';
    }
    if (band.mute) {
        return 'muted';
    }
    const silenced = bypassed || !band.enabled || (soloed && !band.solo);
    return silenced ? 'off' : 'live';
}

/** What each shown band does, by the engine's rules: Mid/side ignores solo and plays two bands. */
export const laneStates = (routed: Routed): LaneState[] => {
    const soloed = routed.routing !== 'mid-side' && routed.bands.some((band) => band.solo);
    return routed.bands.map((band, index) => laneState(band, index, soloed, routed));
};

/** 1.5px at -54 dB and below, 12px at 0 dB; a silent band keeps a hairline. */
export const strandWidth = (state: LaneState, level: number | undefined): number => {
    if (state !== 'live' || level === undefined) {
        return 1.2;
    }
    return Math.max(1.5, Math.min(12, (12 * (level + 54)) / 54));
};

/** A lane's strand: how thick, and whether it carries a signal the band leaves as it is. */
export type LaneStrand = { width: number; passing: boolean };

type Signal = {
    levels: readonly number[];
    /** What reaches the first band. */
    inputLevel: number;
    /** A chain hands the signal on through a band that is muted or off. */
    passes: boolean;
};

/** A passing strand is as thick as the signal of the last band before it that sounds. */
export const laneStrands = (states: readonly LaneState[], { levels, inputLevel, passes }: Signal): LaneStrand[] => {
    let sounding = inputLevel;
    return states.map((state, index) => {
        const level = levels[index];
        if (state === 'live') {
            sounding = level ?? sounding;
        }
        const passing = passes && (state === 'muted' || state === 'off');
        return { width: passing ? strandWidth('live', sounding) : strandWidth(state, level), passing };
    });
};

/** A meter reads this low for silence. */
const SILENCE_DB = -100;

export function formatLevel(level: number, fineDecimals = 1): string {
    // Judged as printed, so a reading a hair above the floor is not spelled as the floor.
    if (Number(level.toFixed(Math.max(1, fineDecimals))) <= SILENCE_DB) {
        return '−∞ dB';
    }
    const text = formatStepDecimals(Math.abs(level), 1, fineDecimals);
    if (Number(text) === 0) {
        return `${text} dB`;
    }
    return `${level > 0 ? '+' : '−'}${text} dB`;
}

const SILENT_WORDS: Readonly<Record<Exclude<LaneState, 'live'>, string>> = {
    muted: 'Muted',
    off: 'Off',
    unused: 'Not used',
};

export const laneWords = (state: LaneState, level: number | undefined): string => {
    if (state !== 'live') {
        return SILENT_WORDS[state];
    }
    return level === undefined ? '' : formatLevel(level);
};

/** What Mid/side does that no lane shows by itself. */
export const midSideNotes = (routing: BacteriaRoutingMode, bands: readonly BacteriaBand[]): string[] => {
    if (routing !== 'mid-side') {
        return [];
    }
    const notes = bands.length === 1 ? ['Side passes direct'] : [];
    if (bands.some((band) => band.solo)) {
        notes.push('Solo ignored in M/S');
    }
    return notes;
};

export const laneName = (routing: BacteriaRoutingMode, index: number): string => {
    const part = routing === 'mid-side' ? ['mid', 'side'][index] : undefined;
    return part === undefined ? `Band ${index + 1}` : `Band ${index + 1}, ${part}`;
};

export const strandEnd = (routing: BacteriaRoutingMode, width: number, isLast: boolean): number =>
    routing === 'serial' && !isLast ? width - SERIAL_END_INSET : width;

/** From the end of one strand back to the start of the next, between their lanes. */
export const serialReturn = ({ middle: y, height }: Lane, width: number): string => {
    const turn = width - SERIAL_END_INSET;
    const between = y + height / 2;
    const next = y + height;
    const r = Math.min(9, height / 4);
    return `M${turn} ${y}q8 0 8 ${r}V${between - r}q0 ${r} -8 ${r}H12q-8 0 -8 ${r}V${next - r}q0 ${r} 8 ${r}h6`;
};

/** The input splitting into the mid lane above and the side lane below. */
export const midSideFork = (mid: Lane, side: Lane): string => {
    const split = (mid.middle + side.middle) / 2;
    return `M4 ${split}V${mid.middle + 9}q0 -9 9 -9h5M4 ${split}V${side.middle - 9}q0 9 9 9h5`;
};
