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
    readObject(source, path, ['bpm', 'from', 'to'], errors);
    const bpm = readNumber(source, 'bpm', path, errors, 'positive');
    const from = readNumber(source, 'from', path, errors, 'nonNegative');
    const to = readNumber(source, 'to', path, errors, 'nonNegative');
    if (bpm === undefined || from === undefined || to === undefined) {
        return undefined;
    }
    if (to <= from) {
        fail(errors, `${path}/to`, `must be greater than from (${from})`);
        return undefined;
    }
    return { bpm, from, to };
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
    const keys = ['kind', 'id', 'capture', 'metric', 'bpm', 'before', 'after', 'expected', 'tolerance'];
    readObject(source, path, keys, errors);
    const metric = readEnum(source, 'metric', path, errors, AUTOMATION_METRICS);
    const bpm = readNumber(source, 'bpm', path, errors, 'positive');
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
        bpm === undefined ||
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
    return { kind: 'change' as const, ...common, metric, bpm, before, after, expected, tolerance };
}

export function parseStepExpectation(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    const keys = ['kind', 'id', 'capture', 'metric', 'bpm', 'atBeat', 'windowBeats', 'expected', 'tolerance'];
    readObject(source, path, [...keys, 'maxOffsetMs'], errors);
    const metric = readEnum(source, 'metric', path, errors, AUTOMATION_METRICS);
    const bpm = readNumber(source, 'bpm', path, errors, 'positive');
    const atBeat = readNumber(source, 'atBeat', path, errors, 'nonNegative');
    const windowBeats = readNumber(source, 'windowBeats', path, errors, 'positive');
    const expected = readNumber(source, 'expected', path, errors, 'finite');
    const tolerance = readNumber(source, 'tolerance', path, errors, 'positive');
    const maxOffsetMs = readNumber(source, 'maxOffsetMs', path, errors, 'positive');
    if (
        metric === undefined ||
        bpm === undefined ||
        atBeat === undefined ||
        windowBeats === undefined ||
        expected === undefined ||
        tolerance === undefined ||
        maxOffsetMs === undefined
    ) {
        return undefined;
    }
    if (admitsNoMovement(tolerance, expected, path, errors)) {
        return undefined;
    }
    const halfMs = (windowBeats * 60_000) / bpm;
    if (maxOffsetMs >= halfMs) {
        fail(errors, `${path}/maxOffsetMs`, `must be shorter than windowBeats (${halfMs} ms)`);
        return undefined;
    }
    const parsed = { metric, bpm, atBeat, windowBeats, expected, tolerance, maxOffsetMs };
    return { kind: 'step' as const, ...common, ...parsed };
}
