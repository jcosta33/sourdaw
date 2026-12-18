import { amplitudeToDb, MAX_LISTED_EVENTS, type Channels } from './dsp';

/**
 * Click detection works on the second difference d[n] = x[n] - 2x[n-1] + x[n-2],
 * which cancels smooth low-frequency content and leaves impulses and steps.
 *
 * Musical transients (drum onsets) also produce detections. That is accepted
 * for v1: the scenario decides where clicks are forbidden.
 */

/** Below this |d| a detection is inaudible (about -60 dBFS) whatever the context. */
const CLICK_ABSOLUTE_FLOOR = 1e-3;
/** A click must stand this many times above the local second-difference RMS. */
const CLICK_RATIO = 8;
/** Context window for the local RMS, centred on the candidate. */
const CONTEXT_SECONDS = 0.01;
/** The candidate's own neighbourhood is excluded so a click cannot hide itself. */
const EXCLUDE_SECONDS = 0.0005;
/** Detections closer than this belong to one audible event. */
const MERGE_SECONDS = 0.005;

/** A step must be this large... */
const STEP_MIN_JUMP = 0.25;
/** ...while the signal on each side stays within this peak-to-peak range (near silence). */
const STEP_MAX_NEIGHBOUR_SPREAD = 0.05;
const STEP_NEIGHBOUR_SECONDS = 0.002;

export type ClickEvent = { timeSeconds: number; channel: number; magnitudeDb: number; ratioDb: number };
export type DiscontinuityEvent = { timeSeconds: number; channel: number; step: number };
export type ClickMetrics = { count: number; events: ClickEvent[] };
export type DiscontinuityMetrics = { count: number; events: DiscontinuityEvent[] };

type Candidate = { index: number; magnitude: number; rms: number };

function secondDifference(channel: Float32Array, length: number): Float64Array {
    const diff = new Float64Array(length);
    for (let index = 2; index < length; index++) {
        diff[index] = channel[index]! - 2 * channel[index - 1]! + channel[index - 2]!;
    }
    return diff;
}

function findCandidates(diff: Float64Array, sampleRate: number): Candidate[] {
    const prefix = new Float64Array(diff.length + 1);
    for (let index = 0; index < diff.length; index++) {
        prefix[index + 1] = prefix[index]! + diff[index]! * diff[index]!;
    }
    const half = Math.round((CONTEXT_SECONDS / 2) * sampleRate);
    const exclude = Math.round(EXCLUDE_SECONDS * sampleRate);
    const sumRange = (from: number, to: number) => prefix[Math.min(diff.length, to)]! - prefix[Math.max(0, from)]!;
    const candidates: Candidate[] = [];
    for (let index = 2; index < diff.length; index++) {
        const magnitude = Math.abs(diff[index]!);
        if (magnitude < CLICK_ABSOLUTE_FLOOR) {
            continue;
        }
        const outerFrom = Math.max(0, index - half);
        const outerTo = Math.min(diff.length, index + half + 1);
        const innerFrom = Math.max(0, index - exclude);
        const innerTo = Math.min(diff.length, index + exclude + 1);
        const contextCount = outerTo - outerFrom - (innerTo - innerFrom);
        const contextSum = sumRange(outerFrom, outerTo) - sumRange(innerFrom, innerTo);
        const rms = contextCount > 0 ? Math.sqrt(Math.max(0, contextSum) / contextCount) : 0;
        if (magnitude > CLICK_RATIO * rms) {
            candidates.push({ index, magnitude, rms });
        }
    }
    return candidates;
}

function mergeCandidates(candidates: Candidate[], sampleRate: number): Candidate[] {
    const gap = MERGE_SECONDS * sampleRate;
    const merged: Candidate[] = [];
    let previousIndex = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
        const last = merged[merged.length - 1];
        if (last !== undefined && candidate.index - previousIndex <= gap) {
            if (candidate.magnitude > last.magnitude) {
                merged[merged.length - 1] = candidate;
            }
        } else {
            merged.push(candidate);
        }
        previousIndex = candidate.index;
    }
    return merged;
}

export function measureClicks(channels: Channels, length: number, sampleRate: number): ClickMetrics {
    const events: ClickEvent[] = [];
    let count = 0;
    for (const [channelIndex, channel] of channels.entries()) {
        const diff = secondDifference(channel, length);
        for (const click of mergeCandidates(findCandidates(diff, sampleRate), sampleRate)) {
            count++;
            events.push({
                // d[n] is centred on sample n-1.
                timeSeconds: (click.index - 1) / sampleRate,
                channel: channelIndex,
                magnitudeDb: amplitudeToDb(click.magnitude),
                ratioDb: amplitudeToDb(click.magnitude / Math.max(click.rms, 1e-12)),
            });
        }
    }
    events.sort((a, b) => a.timeSeconds - b.timeSeconds);
    return { count, events: events.slice(0, MAX_LISTED_EVENTS) };
}

function peakToPeak(channel: Float32Array, from: number, to: number): number {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let index = Math.max(0, from); index < Math.min(channel.length, to); index++) {
        min = Math.min(min, channel[index]!);
        max = Math.max(max, channel[index]!);
    }
    return max - min;
}

/** A large one-sample step with quiet signal on both sides. */
export function measureDiscontinuities(channels: Channels, length: number, sampleRate: number): DiscontinuityMetrics {
    const neighbour = Math.round(STEP_NEIGHBOUR_SECONDS * sampleRate);
    const events: DiscontinuityEvent[] = [];
    let count = 0;
    for (const [channelIndex, channel] of channels.entries()) {
        for (let index = 1; index < length; index++) {
            const step = channel[index]! - channel[index - 1]!;
            if (Math.abs(step) <= STEP_MIN_JUMP) {
                continue;
            }
            const before = peakToPeak(channel, index - neighbour, index);
            const after = peakToPeak(channel, index, index + neighbour);
            if (before < STEP_MAX_NEIGHBOUR_SPREAD && after < STEP_MAX_NEIGHBOUR_SPREAD) {
                count++;
                events.push({ timeSeconds: index / sampleRate, channel: channelIndex, step });
            }
        }
    }
    events.sort((a, b) => a.timeSeconds - b.timeSeconds);
    return { count, events: events.slice(0, MAX_LISTED_EVENTS) };
}
