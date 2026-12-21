import {
    fail,
    readEnum,
    readKebab,
    readNumber,
    readObject,
    readOptionalNumber,
    readRecord,
    type Errors,
} from './scenarioFields';

import type { CaptureSpec, ScenarioStep } from './scenarioTypes';

const STEP_KINDS = ['setLoop', 'loopOff', 'seek', 'play', 'stop', 'wait', 'capture'] as const;
const CAPTURE_KINDS = ['export', 'loopback'] as const;
const EXPORT_RANGES = ['song', 'loop'] as const;

function parseCapture(value: unknown, path: string, errors: Errors): CaptureSpec | undefined {
    const base = readRecord(value, path, errors);
    if (base === undefined) {
        return undefined;
    }
    const kind = readEnum(base, 'kind', path, errors, CAPTURE_KINDS);
    if (kind === 'export') {
        const exportObject = readObject(value, path, ['kind', 'range'], errors);
        const range = readEnum(base, 'range', path, errors, EXPORT_RANGES);
        return exportObject !== undefined && range !== undefined ? { kind, range } : undefined;
    }
    if (kind === 'loopback') {
        readObject(value, path, ['kind', 'seconds', 'fromBar'], errors);
        const seconds = readNumber(base, 'seconds', path, errors, 'positive');
        const fromBar = readOptionalNumber(base, 'fromBar', path, errors, 'positiveInteger');
        if (seconds === undefined || (base.fromBar !== undefined && fromBar === undefined)) {
            return undefined;
        }
        return { kind, seconds, fromBar };
    }
    return undefined;
}

function parseSetLoop(value: Record<string, unknown>, path: string, errors: Errors): ScenarioStep | undefined {
    readObject(value, path, ['kind', 'startBar', 'endBar'], errors);
    const startBar = readNumber(value, 'startBar', path, errors, 'positiveInteger');
    const endBar = readNumber(value, 'endBar', path, errors, 'positiveInteger');
    if (startBar === undefined || endBar === undefined) {
        return undefined;
    }
    if (endBar <= startBar) {
        fail(errors, `${path}/endBar`, `must be greater than startBar (${startBar})`);
        return undefined;
    }
    return { kind: 'setLoop', startBar, endBar };
}

function parseSeek(source: Record<string, unknown>, path: string, errors: Errors): ScenarioStep | undefined {
    readObject(source, path, ['kind', 'bar'], errors);
    const bar = readNumber(source, 'bar', path, errors, 'positiveInteger');
    return bar === undefined ? undefined : { kind: 'seek', bar };
}

function parseWait(source: Record<string, unknown>, path: string, errors: Errors): ScenarioStep | undefined {
    readObject(source, path, ['kind', 'seconds'], errors);
    const seconds = readNumber(source, 'seconds', path, errors, 'positive');
    return seconds === undefined ? undefined : { kind: 'wait', seconds };
}

function parseCaptureStep(source: Record<string, unknown>, path: string, errors: Errors): ScenarioStep | undefined {
    readObject(source, path, ['kind', 'id', 'capture'], errors);
    const id = readKebab(source, 'id', path, errors);
    const capture = parseCapture(source.capture, `${path}/capture`, errors);
    return id === undefined || capture === undefined ? undefined : { kind: 'capture', id, capture };
}

function parseStep(value: unknown, path: string, errors: Errors): ScenarioStep | undefined {
    const base = readRecord(value, path, errors);
    if (base === undefined) {
        return undefined;
    }
    const kind = readEnum(base, 'kind', path, errors, STEP_KINDS);
    if (kind === undefined) {
        return undefined;
    }
    if (kind === 'setLoop') {
        return parseSetLoop(base, path, errors);
    }
    if (kind === 'seek') {
        return parseSeek(base, path, errors);
    }
    if (kind === 'wait') {
        return parseWait(base, path, errors);
    }
    if (kind === 'capture') {
        return parseCaptureStep(base, path, errors);
    }
    readObject(base, path, ['kind'], errors);
    return { kind };
}

export function parseSteps(value: unknown, errors: Errors): ScenarioStep[] | undefined {
    if (!Array.isArray(value)) {
        fail(errors, '/steps', 'must be an array');
        return undefined;
    }
    const steps = value.map((step, index) => parseStep(step, `/steps/${index}`, errors));
    const parsed: ScenarioStep[] = [];
    for (const step of steps) {
        if (step === undefined) {
            return undefined;
        }
        parsed.push(step);
    }
    return parsed;
}
