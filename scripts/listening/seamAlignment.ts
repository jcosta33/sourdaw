import { alignSignals } from './alignSignals';
import { mixToMono } from './dsp';

import type { DiscontinuityEvent } from './clickMetrics';
import type { SignalData } from './compareSignals';
import type { SeamWindow } from './scenarioTypes';

/**
 * Below this normalised correlation the live audio after a predicted seam does not match the
 * opening of the export well enough to say where the seam is, so its verdict is inconclusive.
 * Live Web Audio against a native export of the Amber Crumb pilot measured about 0.78.
 */
export const SEAM_MIN_CORRELATION = 0.5;
/** The aligned segment starts this long after the predicted seam, past any plausible output latency. */
const SEGMENT_OFFSET_SECONDS = 0.6;
const SEGMENT_SECONDS = 3;
/** The lag search: the seam may sit this far either side of the segment start. */
const SEARCH_SECONDS = 0.75;
/** A live hit and an export hit this close in musical position are the same event. */
export const CROSS_CHECK_SECONDS = 0.02;

/** Where one seam was found in the capture, or why it could not be. */
export type SeamLocation = {
    key: string;
    index: number;
    /** Play time plus whole beats: the uncorrected estimate the search starts from. */
    predictedSeconds: number;
    /** The aligned seam: the capture time at which the export's opening resumes. Null when not located. */
    seconds: number | null;
    correlation: number | null;
    /** Null when the seam was located with at least `SEAM_MIN_CORRELATION`. */
    inconclusive: string | null;
};

export type UnclassifiedHit = {
    timeSeconds: number;
    ratioDb: number;
    /** Seconds into the export at the same musical position, or null when it lies outside the export. */
    exportSeconds: number | null;
    /** `export-hit`: the export jumps there too; `live-only`: it does not; `unknown`: cannot tell. */
    exportCheck: 'export-hit' | 'live-only' | 'outside-export' | 'unknown';
};

/** Seams of one loop geometry share a key, so several expectations reuse one alignment. */
export function seamKey(window: SeamWindow): string {
    return `${window.reference}:${window.firstSeamBeats}+${window.loopBeats}x${window.index - 1}@${window.bpm}`;
}

export function loopSeconds(window: SeamWindow): number {
    return (window.loopBeats * 60) / window.bpm;
}

function predictedSeam(window: SeamWindow, playStartSeconds: number): number {
    const beats = window.firstSeamBeats + (window.index - 1) * window.loopBeats;
    return playStartSeconds + (beats * 60) / window.bpm;
}

function monoRange(signal: SignalData, start: number, end: number): Float32Array {
    return mixToMono(
        signal.channels.map((channel) => channel.subarray(start, end)),
        end - start
    );
}

function inconclusive(base: Omit<SeamLocation, 'seconds' | 'correlation' | 'inconclusive'>, reason: string) {
    return { ...base, seconds: null, correlation: null, inconclusive: reason };
}

/**
 * Finds one seam by aligning a few seconds of live audio after its predicted time with the
 * opening of the export, which starts at the loop start. The export sample that the segment
 * start maps to gives the seam: capture[n] matches reference[n - lag], so the export's first
 * sample sits at segment start + lag.
 */
export function locateSeam(
    live: SignalData,
    exported: SignalData,
    window: SeamWindow,
    playStartSeconds: number | undefined
): SeamLocation {
    const base = { key: seamKey(window), index: window.index, predictedSeconds: Number.NaN };
    if (playStartSeconds === undefined) {
        return inconclusive(base, 'the Play time of the capture is unknown');
    }
    const predictedSeconds = predictedSeam(window, playStartSeconds);
    const located = { ...base, predictedSeconds };
    const rate = live.sampleRate;
    if (exported.sampleRate !== rate) {
        return inconclusive(located, `the export runs at ${exported.sampleRate} Hz, the capture at ${rate} Hz`);
    }
    const start = Math.round((predictedSeconds + SEGMENT_OFFSET_SECONDS) * rate);
    const end = start + Math.round(SEGMENT_SECONDS * rate);
    if (end > live.length) {
        return inconclusive(located, 'the capture ends before the audio after the seam');
    }
    const referenceLength = Math.min(exported.length, Math.round((SEGMENT_SECONDS + 2 * SEARCH_SECONDS) * rate));
    const segment = monoRange(live, start, end);
    const reference = monoRange(exported, 0, referenceLength);
    let alignment;
    try {
        alignment = alignSignals(segment, reference, rate, SEARCH_SECONDS * 1000);
    } catch (error) {
        return inconclusive(located, error instanceof Error ? error.message : String(error));
    }
    const seconds = (start + alignment.lagSamples) / rate;
    const correlation = alignment.correlation;
    // Negated so a NaN correlation is inconclusive rather than comparing false.
    const weak = !(correlation >= SEAM_MIN_CORRELATION);
    const reason = weak ? `alignment correlation ${correlation.toFixed(3)} is below ${SEAM_MIN_CORRELATION}` : null;
    return { ...located, seconds, correlation, inconclusive: reason };
}

/** One location per distinct seam the capture's expectations name. */
export function locateSeams(
    live: SignalData,
    exported: SignalData,
    windows: readonly SeamWindow[],
    playStartSeconds: number | undefined
): SeamLocation[] {
    const byKey = new Map<string, SeamLocation>();
    for (const window of windows) {
        const key = seamKey(window);
        if (!byKey.has(key)) {
            byKey.set(key, locateSeam(live, exported, window, playStartSeconds));
        }
    }
    return [...byKey.values()].sort((a, b) => a.index - b.index);
}

/** The export time at the same musical position as capture time `t`, from the nearest located seam before it. */
function exportPosition(t: number, seams: readonly number[], loop: number): number {
    const before = seams.filter((seam) => seam <= t);
    const latest = before.at(-1);
    if (latest !== undefined) {
        return t - latest;
    }
    // Before the first located seam the capture plays the end of the previous pass.
    return t - seams[0]! + loop;
}

/**
 * Live discontinuities outside every seam window, each cross-checked against the export at the
 * same musical position. They are informational: a live-only hit is a lead, not a verdict.
 */
export function unclassifiedHits(input: {
    liveEvents: readonly DiscontinuityEvent[];
    windows: readonly (readonly [number, number])[];
    seams: readonly SeamLocation[];
    loopSeconds: number;
    exportEvents: { count: number; events: readonly DiscontinuityEvent[] };
    exportSeconds: number;
}): UnclassifiedHit[] {
    const located = input.seams.flatMap((seam) => (seam.inconclusive === null && seam.seconds !== null ? [seam.seconds] : []));
    const truncated = input.exportEvents.count > input.exportEvents.events.length;
    return input.liveEvents
        .filter((event) => !input.windows.some(([from, to]) => event.timeSeconds >= from && event.timeSeconds <= to))
        .map((event): UnclassifiedHit => {
            const hit = { timeSeconds: event.timeSeconds, ratioDb: event.ratioDb };
            if (located.length === 0) {
                return { ...hit, exportSeconds: null, exportCheck: 'unknown' };
            }
            const position = exportPosition(event.timeSeconds, located, input.loopSeconds);
            if (position < 0 || position > input.exportSeconds) {
                return { ...hit, exportSeconds: null, exportCheck: 'outside-export' };
            }
            const matched = input.exportEvents.events.some(
                (entry) => Math.abs(entry.timeSeconds - position) <= CROSS_CHECK_SECONDS
            );
            let exportCheck: UnclassifiedHit['exportCheck'] = matched ? 'export-hit' : 'live-only';
            if (!matched && truncated) {
                exportCheck = 'unknown';
            }
            return { ...hit, exportSeconds: position, exportCheck };
        });
}
