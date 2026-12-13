export const OVERDUB_PAGE_FRAMES = 128;
export const OVERDUB_POLL_MS = 4;

export const overdubControl = {
    quantum: 0,
    started: 1,
    finished: 2,
    missed: 3,
    retired: 4,
    /** Quanta the preview dated past a stale `currentFrame` (see `workletFrameClock`). */
    correctedQuanta: 5,
} as const;

export const overdubPosition = {
    renderReady: 0,
    firstDue: 1,
    finish: 2,
    firstMiss: 3,
} as const;

const CONTROL_WORDS = 6;
const POSITION_WORDS = 4;
const BANKS = 2;
const VALUES_PER_FRAME = 4;

export type OverdubCaptureRing = {
    sab: SharedArrayBuffer;
    channelCount: 1 | 2;
    inputLatencySeconds: number | null;
};

export type OverdubPageOptions = {
    buffer: SharedArrayBuffer;
    origin: number;
    period: number;
};

export type OverdubPreviewInit = {
    type: 'init';
    pages: OverdubPageOptions;
    capture: Pick<OverdubCaptureRing, 'sab' | 'channelCount'>;
    baseLeft: Float32Array;
    baseRight: Float32Array;
    compensation: number;
    feedback: number;
    fadeFrames: number;
    sampleRate: number;
};

export type OverdubPreviewReply =
    | { type: 'ready'; renderFrame: number; frameBudget: number; reserve: number }
    | { type: 'unavailable'; reason: 'deadline-budget'; frameBudget: number; reserve: number }
    | { type: 'missed'; frame: number; publishedThrough: number }
    | { type: 'error'; reason: string };

function pageCount(period: number): number {
    return Math.ceil(period / OVERDUB_PAGE_FRAMES);
}

export function overdubPageByteLength(period: number): number {
    const slots = BANKS * pageCount(period);
    return (
        (CONTROL_WORDS + slots) * Int32Array.BYTES_PER_ELEMENT +
        (POSITION_WORDS + slots) * Float64Array.BYTES_PER_ELEMENT +
        BANKS * period * VALUES_PER_FRAME * Float32Array.BYTES_PER_ELEMENT
    );
}

export function createOverdubPages(period: number, origin: number): OverdubPageOptions {
    const bytes = overdubPageByteLength(period);
    try {
        return { buffer: new SharedArrayBuffer(bytes), origin, period };
    } catch (error) {
        throw new Error(`Live overdub could not allocate ${bytes} bytes of phase pages.`, { cause: error });
    }
}

export function openOverdubPages({ buffer, period }: OverdubPageOptions) {
    const pagesPerBank = pageCount(period);
    const slots = BANKS * pagesPerBank;
    const positions = new Float64Array(buffer, CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT, POSITION_WORDS + slots);
    const versionOffset = positions.byteOffset + positions.byteLength;
    const versions = new Int32Array(buffer, versionOffset, slots);
    const pcmOffset = versionOffset + versions.byteLength;
    const pcmLength = BANKS * period * VALUES_PER_FRAME;
    if (buffer.byteLength !== pcmOffset + pcmLength * Float32Array.BYTES_PER_ELEMENT) {
        throw new RangeError('The Loop Station overdub page buffer does not match its period.');
    }
    return {
        pagesPerBank,
        control: new Int32Array(buffer, 0, CONTROL_WORDS),
        positions,
        versions,
        pcm: new Float32Array(buffer, pcmOffset, pcmLength),
    };
}

export function overdubPageSlot(cycle: number, phase: number, pagesPerBank: number): number {
    return (cycle % BANKS) * pagesPerBank + Math.floor(phase / OVERDUB_PAGE_FRAMES);
}

export function overdubPcmOffset(cycle: number, phase: number, period: number): number {
    return ((cycle % BANKS) * period + phase) * VALUES_PER_FRAME;
}

export function overdubEpochIndex(slot: number): number {
    return POSITION_WORDS + slot;
}

export function overdubPositivePhase(relativeFrame: number, period: number): number {
    const phase = relativeFrame % period;
    return phase < 0 ? phase + period : phase;
}
