import { dbToAmplitude, MAX_LISTED_EVENTS, type Channels } from './dsp';

/** A frame is silent when every channel is below -120 dBFS (this includes exact zeros). */
const SILENCE_AMPLITUDE = dbToAmplitude(-120);
/** The program starts at the first and ends at the last sample above -90 dBFS. */
const PROGRAM_AMPLITUDE = dbToAmplitude(-90);
/** Shorter dropouts are not reported; 5 ms is the shortest gap that is audible as a dropout. */
const MIN_GAP_SECONDS = 0.005;

export type SilenceGap = { startSeconds: number; durationSeconds: number };
export type SilenceMetrics = {
    count: number;
    events: SilenceGap[];
    leadingSilenceSeconds: number;
    trailingSilenceSeconds: number;
};

function frameIsAbove(channels: Channels, index: number, amplitude: number): boolean {
    for (const channel of channels) {
        if (Math.abs(channel[index]!) > amplitude) {
            return true;
        }
    }
    return false;
}

function findProgramBounds(channels: Channels, length: number): { first: number; last: number } | null {
    let first = -1;
    for (let index = 0; index < length; index++) {
        if (frameIsAbove(channels, index, PROGRAM_AMPLITUDE)) {
            first = index;
            break;
        }
    }
    if (first < 0) {
        return null;
    }
    for (let index = length - 1; index >= first; index--) {
        if (frameIsAbove(channels, index, PROGRAM_AMPLITUDE)) {
            return { first, last: index };
        }
    }
    return null;
}

/** Silent gaps strictly inside the program, plus the silence before and after it. */
export function measureSilence(channels: Channels, length: number, sampleRate: number): SilenceMetrics {
    const bounds = findProgramBounds(channels, length);
    if (bounds === null) {
        return { count: 0, events: [], leadingSilenceSeconds: length / sampleRate, trailingSilenceSeconds: 0 };
    }
    const minGapFrames = Math.ceil(MIN_GAP_SECONDS * sampleRate);
    const events: SilenceGap[] = [];
    let count = 0;
    let runStart = -1;
    const closeRun = (end: number) => {
        if (runStart >= 0 && end - runStart >= minGapFrames) {
            count++;
            if (events.length < MAX_LISTED_EVENTS) {
                events.push({ startSeconds: runStart / sampleRate, durationSeconds: (end - runStart) / sampleRate });
            }
        }
        runStart = -1;
    };
    for (let index = bounds.first + 1; index < bounds.last; index++) {
        if (frameIsAbove(channels, index, SILENCE_AMPLITUDE)) {
            closeRun(index);
        } else if (runStart < 0) {
            runStart = index;
        }
    }
    closeRun(bounds.last);
    return {
        count,
        events,
        leadingSilenceSeconds: bounds.first / sampleRate,
        trailingSilenceSeconds: (length - 1 - bounds.last) / sampleRate,
    };
}
