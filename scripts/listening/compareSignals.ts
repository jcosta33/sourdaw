import { alignSignals, DEFAULT_ALIGN_MAX_MS } from './alignSignals';
import { amplitudeToDb, mixToMono, type Channels } from './dsp';

const WINDOW_SECONDS = 0.1;
/** Windows where the reference is quieter than this say nothing about the residual. */
const QUIET_REFERENCE_DBFS = -70;

export type SignalData = { sampleRate: number; channels: Channels; length: number };

export type ResidualWindow = { startSeconds: number; residualDb: number; quiet: boolean };

export type Comparison = {
    /** `mean` when a multichannel reference was averaged to match a mono capture. */
    referenceDownmix: 'mean' | null;
    lagSamples: number;
    /** capture length minus reference length in frames; the null residual counts only the aligned overlap. */
    lengthDifferenceSamples: number;
    /** Null residual in which samples outside the overlap count as differing from silence. */
    strictNullResidualDb: number;
    lagSeconds: number;
    correlation: number;
    /** 20 log10(rms(capture - reference) / rms(reference)), no gain matching. */
    nullResidualDb: number;
    gainMatchedResidualDb: number;
    gainDb: number | null;
    windows: ResidualWindow[];
    worstWindow: { startSeconds: number; residualDb: number } | null;
};

export type Range = { captureStart: number; referenceStart: number; length: number };

/** Capture and reference sample ranges that overlap once `lag` is applied. */
export function overlapRange(captureLength: number, referenceLength: number, lag: number): Range {
    const captureStart = Math.max(0, lag);
    const captureEnd = Math.min(captureLength, referenceLength + lag);
    return { captureStart, referenceStart: captureStart - lag, length: Math.max(0, captureEnd - captureStart) };
}

type Sums = { reference: number; difference: number; cross: number };

/** Sums over `[offset, offset + count)` of the overlap, across all channels. */
function accumulate(capture: Channels, reference: Channels, range: Range, offset: number, count: number): Sums {
    const sums: Sums = { reference: 0, difference: 0, cross: 0 };
    for (const [channel, captureData] of capture.entries()) {
        const referenceData = reference[channel]!;
        for (let index = 0; index < count; index++) {
            const c = captureData[range.captureStart + offset + index]!;
            const r = referenceData[range.referenceStart + offset + index]!;
            sums.reference += r * r;
            sums.difference += (c - r) * (c - r);
            sums.cross += c * r;
        }
    }
    return sums;
}

function residualDb(differenceEnergy: number, referenceEnergy: number): number {
    if (referenceEnergy <= 0) {
        return differenceEnergy === 0 ? amplitudeToDb(0) : 0;
    }
    return amplitudeToDb(Math.sqrt(differenceEnergy / referenceEnergy));
}

/** Energy of every channel's samples outside `[start, end)`. */
function energyOutside(channels: Channels, start: number, end: number): number {
    let energy = 0;
    for (const channel of channels) {
        for (let index = 0; index < channel.length; index++) {
            if (index < start || index >= end) {
                energy += channel[index]! * channel[index]!;
            }
        }
    }
    return energy;
}

function totalEnergy(channels: Channels): number {
    return energyOutside(channels, 0, 0);
}

/**
 * Residual of an exact repeat: the overlap's difference energy plus the energy of the
 * samples either signal has beyond the overlap, which differ from silence. A truncated or
 * padded render therefore cannot read as a perfect null.
 */
function strictResidual(capture: Channels, reference: Channels, range: Range, overlapDifference: number): number {
    const captureEnd = range.captureStart + range.length;
    const referenceEnd = range.referenceStart + range.length;
    const difference =
        overlapDifference +
        energyOutside(capture, range.captureStart, captureEnd) +
        energyOutside(reference, range.referenceStart, referenceEnd);
    return residualDb(difference, totalEnergy(reference));
}

function gainMatchedResidual(capture: Channels, reference: Channels, range: Range, gain: number): number {
    let difference = 0;
    let referenceEnergy = 0;
    for (const [channel, captureData] of capture.entries()) {
        const referenceData = reference[channel]!;
        for (let index = 0; index < range.length; index++) {
            const r = referenceData[range.referenceStart + index]!;
            const error = captureData[range.captureStart + index]! - gain * r;
            difference += error * error;
            referenceEnergy += r * r;
        }
    }
    return residualDb(difference, referenceEnergy);
}

function measureWindows(capture: Channels, reference: Channels, range: Range, sampleRate: number): ResidualWindow[] {
    const frames = Math.round(WINDOW_SECONDS * sampleRate);
    const windows: ResidualWindow[] = [];
    for (let offset = 0; offset + frames <= range.length; offset += frames) {
        const sums = accumulate(capture, reference, range, offset, frames);
        const referenceRmsDb = amplitudeToDb(Math.sqrt(sums.reference / (frames * capture.length)));
        windows.push({
            startSeconds: (range.captureStart + offset) / sampleRate,
            residualDb: residualDb(sums.difference, sums.reference),
            quiet: referenceRmsDb < QUIET_REFERENCE_DBFS,
        });
    }
    return windows;
}

function findWorst(windows: readonly ResidualWindow[]): Comparison['worstWindow'] {
    let worst: ResidualWindow | null = null;
    for (const window of windows) {
        if (!window.quiet && (worst === null || window.residualDb > worst.residualDb)) {
            worst = window;
        }
    }
    return worst === null ? null : { startSeconds: worst.startSeconds, residualDb: worst.residualDb };
}

/**
 * Live loopback captures are mono: the receive worklet averages the channels. A mono
 * capture is therefore compared against the channel mean of a multichannel reference,
 * which is what the capture path computes. Any other channel mismatch is an error.
 */
export function matchReferenceChannels(
    capture: SignalData,
    reference: SignalData
): { reference: SignalData; referenceDownmix: 'mean' | null } {
    if (capture.channels.length === reference.channels.length) {
        return { reference, referenceDownmix: null };
    }
    if (capture.channels.length === 1 && reference.channels.length > 1) {
        const mean = mixToMono(reference.channels, reference.length);
        return { reference: { ...reference, channels: [mean] }, referenceDownmix: 'mean' };
    }
    throw new Error(
        `Channel counts differ: capture ${capture.channels.length}, reference ${reference.channels.length}.`
    );
}

export function compareSignals(
    capture: SignalData,
    originalReference: SignalData,
    options: { alignMaxMs?: number | undefined } = {}
): Comparison {
    if (capture.sampleRate !== originalReference.sampleRate) {
        throw new Error(
            `Sample rates differ: capture ${capture.sampleRate} Hz, reference ${originalReference.sampleRate} Hz.`
        );
    }
    const { reference, referenceDownmix } = matchReferenceChannels(capture, originalReference);
    const alignment = alignSignals(
        mixToMono(capture.channels, capture.length),
        mixToMono(reference.channels, reference.length),
        capture.sampleRate,
        options.alignMaxMs ?? DEFAULT_ALIGN_MAX_MS
    );
    const range = overlapRange(capture.length, reference.length, alignment.lagSamples);
    if (range.length === 0) {
        throw new Error('Capture and reference do not overlap after alignment.');
    }
    const total = accumulate(capture.channels, reference.channels, range, 0, range.length);
    const gain = total.reference > 0 ? total.cross / total.reference : 0;
    const windows = measureWindows(capture.channels, reference.channels, range, capture.sampleRate);
    return {
        referenceDownmix,
        lagSamples: alignment.lagSamples,
        lengthDifferenceSamples: capture.length - reference.length,
        strictNullResidualDb: strictResidual(capture.channels, reference.channels, range, total.difference),
        lagSeconds: alignment.lagSamples / capture.sampleRate,
        correlation: alignment.correlation,
        nullResidualDb: residualDb(total.difference, total.reference),
        gainMatchedResidualDb: gainMatchedResidual(capture.channels, reference.channels, range, gain),
        gainDb: gain > 0 ? amplitudeToDb(gain) : null,
        windows,
        worstWindow: findWorst(windows),
    };
}
