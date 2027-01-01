/**
 * The Slice screen's geometry, in the screen's own units: 1168 wide at full size, 373 high.
 * The sample lies in 16 equal pieces, one lane each, over the key that plays it.
 */

import { crumbsEnvelopeLevel } from './crumbsEnvelopeLevel';

import type { EnvelopeParams } from '../../models/CrumbsTypes';

/** The pieces the engine cuts a sample into, on the keys C2 to D♯3. */
export const CRUMBS_SLICE_COUNT = 16;
export const CRUMBS_SCREEN_WIDTH = 1168;
export const CRUMBS_SCREEN_HEIGHT = 373;

const LANE_WIDTH = CRUMBS_SCREEN_WIDTH / CRUMBS_SLICE_COUNT;
const PIECE_INSET = 2.5;
const PIECE_WIDTH = LANE_WIDTH - 2 * PIECE_INSET;
const MIDDLE = 176;
const FULL_SCALE = 112;
/** Silence still draws a hairline. */
const LEAST_HALF_HEIGHT = 0.75;
const FIRST_SLICE_NOTE = 36;
const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

export type CrumbsSliceSample = {
    /** Smallest and largest value per bin over the whole sample: [min0, max0, min1, max1, …]. */
    peaks: number[];
    frameCount: number;
    sampleRate: number;
    envelope: EnvelopeParams;
    /** Semitones; tuned down, a slice lasts longer and the envelope ends earlier in it. */
    tune: number;
};

function sliceStart(frameCount: number, slice: number): number {
    return Math.floor((frameCount * slice) / CRUMBS_SLICE_COUNT);
}

/** Seconds a voice has sounded when it reaches `framesIn` of its slice. */
function sounded({ sampleRate, tune }: CrumbsSliceSample, framesIn: number): number {
    if (sampleRate <= 0) {
        return 0;
    }

    return framesIn / sampleRate / 2 ** (tune / 12);
}

function readExtremes(peaks: number[], from: number, to: number): { low: number; high: number } {
    let low = 0;
    let high = 0;
    for (let bin = from; bin < to; bin++) {
        low = Math.min(low, peaks[bin * 2] ?? 0);
        high = Math.max(high, peaks[bin * 2 + 1] ?? 0);
    }
    return { low, high };
}

type Outline = { top: string[]; bottom: string[] };

function addColumn({ top, bottom }: Outline, x: number, low: number, high: number): void {
    const above = MIDDLE - Math.max(LEAST_HALF_HEIGHT, high * FULL_SCALE);
    const below = MIDDLE + Math.max(LEAST_HALF_HEIGHT, -low * FULL_SCALE);
    top.push(`${x} ${above.toFixed(2)}H${x + 1}`);
    bottom.push(`${x + 1} ${below.toFixed(2)}H${x}`);
}

function closeOutline({ top, bottom }: Outline): string {
    return `M${top.join('L')}L${bottom.toReversed().join('L')}Z`;
}

/** One piece: the recording as it is, and what is heard of it after the envelope. */
function describePiece(sample: CrumbsSliceSample, slice: number): { recorded: string; heard: string } {
    const start = sliceStart(sample.frameCount, slice);
    const length = sliceStart(sample.frameCount, slice + 1) - start;
    const binCount = Math.floor(sample.peaks.length / 2);
    const framesPerBin = sample.frameCount / binCount;
    const recorded: Outline = { top: [], bottom: [] };
    const heard: Outline = { top: [], bottom: [] };

    for (let column = 0; column < PIECE_WIDTH; column++) {
        const from = Math.floor((start + (length * column) / PIECE_WIDTH) / framesPerBin);
        const to = Math.ceil((start + (length * (column + 1)) / PIECE_WIDTH) / framesPerBin);
        const { low, high } = readExtremes(sample.peaks, from, Math.min(binCount, Math.max(from + 1, to)));
        const framesIn = (length * (column + 0.5)) / PIECE_WIDTH;
        const level = crumbsEnvelopeLevel(sample.envelope, sounded(sample, framesIn));
        const x = slice * LANE_WIDTH + PIECE_INSET + column;

        addColumn(recorded, x, low, high);
        addColumn(heard, x, low * level, high * level);
    }

    return { recorded: closeOutline(recorded), heard: closeOutline(heard) };
}

/** The three paths of the picture; neighbouring pieces are heard in two tones. */
export function describeCrumbsSlicePicture(sample: CrumbsSliceSample): { recorded: string; even: string; odd: string } {
    let recorded = '';
    let even = '';
    let odd = '';
    if (sample.peaks.length < 2 || sample.frameCount <= 0) {
        return { recorded, even, odd };
    }

    for (let slice = 0; slice < CRUMBS_SLICE_COUNT; slice++) {
        const piece = describePiece(sample, slice);
        recorded += piece.recorded;
        if (slice % 2 === 0) {
            even += piece.heard;
        } else {
            odd += piece.heard;
        }
    }

    return { recorded, even, odd };
}

/** The envelope as a line over one piece. */
export function describeCrumbsEnvelopeLine(sample: CrumbsSliceSample, slice: number): string {
    const length = sliceStart(sample.frameCount, slice + 1) - sliceStart(sample.frameCount, slice);
    const points: string[] = [];
    for (let column = 0; column <= PIECE_WIDTH; column += 0.5) {
        const seconds = sounded(sample, (length * column) / PIECE_WIDTH);
        const y = MIDDLE - FULL_SCALE * crumbsEnvelopeLevel(sample.envelope, seconds);
        points.push(`${slice * LANE_WIDTH + PIECE_INSET + column} ${y.toFixed(2)}`);
    }

    return `M${points.join('L')}`;
}

/** Where the newest voice is: its slice, and how far across the screen. Null while nothing plays. */
export function describeCrumbsPlayhead(frame: number, frameCount: number): { slice: number; percent: number } | null {
    if (frame <= 0 || frame >= frameCount) {
        return null;
    }

    const slice = Math.min(CRUMBS_SLICE_COUNT - 1, Math.floor((frame * CRUMBS_SLICE_COUNT) / frameCount));
    const start = sliceStart(frameCount, slice);
    const length = sliceStart(frameCount, slice + 1) - start;
    let within = 0;
    if (length > 0) {
        within = (frame - start) / length;
    }
    const x = slice * LANE_WIDTH + PIECE_INSET + PIECE_WIDTH * within;

    return { slice, percent: (x / CRUMBS_SCREEN_WIDTH) * 100 };
}

/** "Slice 7, F♯2, 1.89 to 2.21 s". */
export function describeCrumbsSlice(slice: number, frameCount: number, sampleRate: number): string {
    const note = FIRST_SLICE_NOTE + slice;
    const name = `${NOTE_NAMES[note % 12] ?? ''}${Math.floor(note / 12) - 1}`;
    if (sampleRate <= 0) {
        return `Slice ${slice + 1}, ${name}`;
    }

    const from = (sliceStart(frameCount, slice) / sampleRate).toFixed(2);
    const to = (sliceStart(frameCount, slice + 1) / sampleRate).toFixed(2);
    return `Slice ${slice + 1}, ${name}, ${from} to ${to} s`;
}
