/** Parsers for the expectations timed in project beats: `change`, `step` and a report's `withinBeats`. */

import { fail, readEnum, readNumber, readNumberValue, readObject, readRecord, type Errors } from './scenarioFields';
import { AUTOMATION_METRICS, type BeatRange, type BeatSpan } from './scenarioTypes';

type Common = { id: string; capture: string };

function parseBeatRange(value: unknown, path: string, errors: Errors): BeatRange | undefined {
    if (!Array.isArray(value) || value.length !== 2) {
        fail(errors, path, 'must be a [from, to] pair of project beats');
        return undefined;
    }
    const from = readNumberValue(value[0], `${path}/0`, errors, 'nonNegative');
    const to = readNumberValue(value[1], `${path}/1`, errors, 'nonNegative');
    if (from === undefined || to === undefined) {
        return undefined;
    }
    if (to <= from) {
        fail(errors, `${path}/1`, `must be greater than the start (${from})`);
        return undefined;
    }
    return [from, to];
}

export function parseBeatSpan(value: unknown, path: string, errors: Errors): BeatSpan | undefined {
    const source = readRecord(value, path, errors);
    if (source === undefined) {
        return undefined;
    }
    readObject(source, path, ['from', 'to'], errors);
    const from = readNumber(source, 'from', path, errors, 'nonNegative');
    const to = readNumber(source, 'to', path, errors, 'nonNegative');
    if (from === undefined || to === undefined) {
        return undefined;
    }
    if (to <= from) {
        fail(errors, `${path}/to`, `must be greater than from (${from})`);
        return undefined;
    }
    return { from, to };
}

/** Refuses a tolerance so wide that a signal which never moved would pass. */
function admitsNoMovement(tolerance: number, expected: number, path: string, errors: Errors): boolean {
    if (tolerance < Math.abs(expected)) {
        return false;
    }
    fail(errors, `${path}/tolerance`, `must be below the expected step size (${Math.abs(expected)})`);
    return true;
}

export function parseChange(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    const keys = ['kind', 'id', 'capture', 'metric', 'before', 'after', 'expected', 'tolerance'];
    readObject(source, path, keys, errors);
    const metric = readEnum(source, 'metric', path, errors, AUTOMATION_METRICS);
    const before = parseBeatRange(source.before, `${path}/before`, errors);
    const after = parseBeatRange(source.after, `${path}/after`, errors);
    const expected = readNumber(source, 'expected', path, errors, 'finite');
    const tolerance = readNumber(source, 'tolerance', path, errors, 'positive');
    if (before !== undefined && after !== undefined && after[0] < before[1]) {
        fail(errors, `${path}/after/0`, `must not start before the before window ends (beat ${before[1]})`);
        return undefined;
    }
    if (
        metric === undefined ||
        before === undefined ||
        after === undefined ||
        expected === undefined ||
        tolerance === undefined
    ) {
        return undefined;
    }
    // An expected change of 0 asks whether the measure holds steady.
    if (expected !== 0 && admitsNoMovement(tolerance, expected, path, errors)) {
        return undefined;
    }
    return { kind: 'change' as const, ...common, metric, before, after, expected, tolerance };
}

/** Level frames are this long, so a split is placed to about this. */
const STEP_TIMING_MS = 20;

/** A centroid varies too much from frame to frame to place a step, so `step` takes level alone. */
function readStepMetric(source: Record<string, unknown>, path: string, errors: Errors): 'levelDb' | undefined {
    const metric = readEnum(source, 'metric', path, errors, AUTOMATION_METRICS);
    if (metric === 'centroidOctaves') {
        const substitute =
            'for a centroid use a change whose before window ends at the event and whose after window starts within the timing tolerance';
        fail(errors, `${path}/metric`, `must be levelDb: ${substitute}`);
        return undefined;
    }
    return metric;
}

export function parseStepExpectation(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    const keys = ['kind', 'id', 'capture', 'metric', 'atBeat', 'windowBeats', 'expected', 'tolerance'];
    readObject(source, path, [...keys, 'maxOffsetMs'], errors);
    const metric = readStepMetric(source, path, errors);
    const atBeat = readNumber(source, 'atBeat', path, errors, 'nonNegative');
    const windowBeats = readNumber(source, 'windowBeats', path, errors, 'positive');
    const expected = readNumber(source, 'expected', path, errors, 'finite');
    const tolerance = readNumber(source, 'tolerance', path, errors, 'positive');
    const maxOffsetMs = readNumber(source, 'maxOffsetMs', path, errors, 'positive');
    if (
        metric === undefined ||
        atBeat === undefined ||
        windowBeats === undefined ||
        expected === undefined ||
        tolerance === undefined ||
        maxOffsetMs === undefined
    ) {
        return undefined;
    }
    if (expected === 0) {
        fail(errors, `${path}/expected`, 'a step needs a nonzero size');
        return undefined;
    }
    if (admitsNoMovement(tolerance, expected, path, errors)) {
        return undefined;
    }
    if (maxOffsetMs < STEP_TIMING_MS) {
        const reason = `must be at least ${STEP_TIMING_MS}: step timing resolves to about ${STEP_TIMING_MS} ms`;
        fail(errors, `${path}/maxOffsetMs`, reason);
        return undefined;
    }
    const parsed = { metric, atBeat, windowBeats, expected, tolerance, maxOffsetMs };
    return { kind: 'step' as const, ...common, ...parsed };
}
