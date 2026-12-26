import { parseBeatSpan, parseChange, parseStepExpectation } from './automationParsers';
import {
    fail,
    readEnum,
    readKebab,
    readNumber,
    readNumberValue,
    readObject,
    readOptionalBoolean,
    readOptionalNumber,
    readRecord,
    type Errors,
} from './scenarioFields';
import {
    ABSENT_EVENTS,
    REPORT_EVENTS,
    THRESHOLD_METRICS,
    type ReportEvent,
    type ScenarioExpectation,
    type SeamWindow,
} from './scenarioTypes';

const EXPECTATION_KINDS = ['threshold', 'absent', 'report', 'null', 'periodic', 'change', 'step'] as const;

type Common = { id: string; capture: string };

function parseThreshold(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    readObject(source, path, ['kind', 'id', 'capture', 'metric', 'min', 'max'], errors);
    const metric = readEnum(source, 'metric', path, errors, THRESHOLD_METRICS);
    const min = readOptionalNumber(source, 'min', path, errors, 'finite');
    const max = readOptionalNumber(source, 'max', path, errors, 'finite');
    if (source.min === undefined && source.max === undefined) {
        fail(errors, path, 'needs at least one bound: min or max');
        return undefined;
    }
    if (min !== undefined && max !== undefined && min > max) {
        fail(errors, `${path}/min`, `must not exceed max (${max})`);
        return undefined;
    }
    if (metric === undefined) {
        return undefined;
    }
    return { kind: 'threshold' as const, ...common, metric, min, max };
}

function parseWithin(value: unknown, path: string, errors: Errors): [number, number] | undefined {
    if (!Array.isArray(value) || value.length !== 2) {
        fail(errors, path, 'must be a [start, end] pair of seconds');
        return undefined;
    }
    const start = readNumberValue(value[0], `${path}/0`, errors, 'nonNegative');
    const end = readNumberValue(value[1], `${path}/1`, errors, 'nonNegative');
    if (start === undefined || end === undefined) {
        return undefined;
    }
    if (end <= start) {
        fail(errors, `${path}/1`, `must be greater than the start (${start})`);
        return undefined;
    }
    return [start, end];
}

function parseOptionalWithin(value: unknown, path: string, errors: Errors): [number, number] | undefined {
    if (value === undefined) {
        return undefined;
    }
    return parseWithin(value, path, errors);
}

function parseSeamWindow(value: unknown, path: string, errors: Errors): SeamWindow | undefined {
    const source = readRecord(value, path, errors);
    if (source === undefined) {
        return undefined;
    }
    readObject(source, path, ['periodBeats', 'bpm', 'index', 'halfWidthSeconds'], errors);
    const periodBeats = readNumber(source, 'periodBeats', path, errors, 'positive');
    const bpm = readNumber(source, 'bpm', path, errors, 'positive');
    const index = readNumber(source, 'index', path, errors, 'positive');
    const halfWidthSeconds = readNumber(source, 'halfWidthSeconds', path, errors, 'positive');
    if (periodBeats === undefined || bpm === undefined || index === undefined || halfWidthSeconds === undefined) {
        return undefined;
    }
    return { periodBeats, bpm, index, halfWidthSeconds };
}

function parseAbsent(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    readObject(source, path, ['kind', 'id', 'capture', 'event', 'withinSeconds', 'aroundSeam'], errors);
    const event = readEnum(source, 'event', path, errors, ABSENT_EVENTS);
    const within = parseOptionalWithin(source.withinSeconds, `${path}/withinSeconds`, errors);
    let aroundSeam: SeamWindow | undefined;
    if (source.aroundSeam !== undefined) {
        aroundSeam = parseSeamWindow(source.aroundSeam, `${path}/aroundSeam`, errors);
    }
    if (source.withinSeconds !== undefined && source.aroundSeam !== undefined) {
        fail(errors, path, 'withinSeconds and aroundSeam are mutually exclusive');
        return undefined;
    }
    const withinBroken = source.withinSeconds !== undefined && within === undefined;
    const seamBroken = source.aroundSeam !== undefined && aroundSeam === undefined;
    if (event === undefined || withinBroken || seamBroken) {
        return undefined;
    }
    return { kind: 'absent' as const, ...common, event, withinSeconds: within, aroundSeam };
}

function parseSeamReport(source: Record<string, unknown>, path: string, errors: Errors, event: ReportEvent) {
    const aroundSeam = parseSeamWindow(source.aroundSeam, `${path}/aroundSeam`, errors);
    const reference = source.reference === undefined ? undefined : readKebab(source, 'reference', path, errors);
    if (aroundSeam === undefined || (source.reference !== undefined && reference === undefined)) {
        return undefined;
    }
    return { event, aroundSeam, reference };
}

function parseBeatReport(source: Record<string, unknown>, path: string, errors: Errors, event: ReportEvent) {
    if (source.reference !== undefined) {
        fail(errors, `${path}/reference`, 'belongs to aroundSeam: a beat window has no export cross-check');
    }
    const withinBeats = parseBeatSpan(source.withinBeats, `${path}/withinBeats`, errors);
    return withinBeats === undefined ? undefined : { event, withinBeats };
}

/** The window decides which report this is; `aroundSeam` and `withinBeats` are exclusive by here. */
function parseReportWindow(source: Record<string, unknown>, path: string, errors: Errors, event: ReportEvent) {
    if (source.withinBeats === undefined) {
        return parseSeamReport(source, path, errors, event);
    }
    return parseBeatReport(source, path, errors, event);
}

function parseReport(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    readObject(source, path, ['kind', 'id', 'capture', 'event', 'aroundSeam', 'withinBeats', 'reference'], errors);
    const event = readEnum(source, 'event', path, errors, REPORT_EVENTS);
    if ((source.aroundSeam === undefined) === (source.withinBeats === undefined)) {
        fail(errors, path, 'needs exactly one of aroundSeam and withinBeats');
        return undefined;
    }
    if (event === undefined) {
        return undefined;
    }
    const parsed = parseReportWindow(source, path, errors, event);
    return parsed === undefined ? undefined : { kind: 'report' as const, ...common, ...parsed };
}

function parseNull(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    readObject(
        source,
        path,
        ['kind', 'id', 'capture', 'reference', 'maxResidualDb', 'gainMatched', 'alignMaxMs', 'strict'],
        errors
    );
    const reference = readKebab(source, 'reference', path, errors);
    const maxResidualDb = readNumber(source, 'maxResidualDb', path, errors, 'finite');
    const gainMatched = readOptionalBoolean(source, 'gainMatched', path, errors);
    const alignMaxMs = readOptionalNumber(source, 'alignMaxMs', path, errors, 'positive');
    const strict = readOptionalBoolean(source, 'strict', path, errors);
    if (strict === true && gainMatched === true) {
        fail(errors, `${path}/strict`, 'cannot be combined with gainMatched: a strict null compares without gain');
    }
    if (reference === undefined || maxResidualDb === undefined) {
        return undefined;
    }
    return { kind: 'null' as const, ...common, reference, maxResidualDb, gainMatched, alignMaxMs, strict };
}

function parsePeriodic(source: Record<string, unknown>, path: string, errors: Errors, common: Common) {
    readObject(source, path, ['kind', 'id', 'capture', 'periodBeats', 'bpm', 'maxResidualDb', 'skipSeconds'], errors);
    const periodBeats = readNumber(source, 'periodBeats', path, errors, 'positive');
    const bpm = readNumber(source, 'bpm', path, errors, 'positive');
    const maxResidualDb = readNumber(source, 'maxResidualDb', path, errors, 'finite');
    const skipSeconds = readOptionalNumber(source, 'skipSeconds', path, errors, 'nonNegative');
    if (periodBeats === undefined || bpm === undefined || maxResidualDb === undefined) {
        return undefined;
    }
    return { kind: 'periodic' as const, ...common, periodBeats, bpm, maxResidualDb, skipSeconds };
}

function parseExpectation(value: unknown, path: string, errors: Errors): ScenarioExpectation | undefined {
    const source = readRecord(value, path, errors);
    if (source === undefined) {
        return undefined;
    }
    const kind = readEnum(source, 'kind', path, errors, EXPECTATION_KINDS);
    const id = readKebab(source, 'id', path, errors);
    const capture = readKebab(source, 'capture', path, errors);
    if (kind === undefined || id === undefined || capture === undefined) {
        return undefined;
    }
    const common = { id, capture };
    if (kind === 'threshold') {
        return parseThreshold(source, path, errors, common);
    }
    if (kind === 'absent') {
        return parseAbsent(source, path, errors, common);
    }
    if (kind === 'report') {
        return parseReport(source, path, errors, common);
    }
    if (kind === 'null') {
        return parseNull(source, path, errors, common);
    }
    if (kind === 'change') {
        return parseChange(source, path, errors, common);
    }
    if (kind === 'step') {
        return parseStepExpectation(source, path, errors, common);
    }
    return parsePeriodic(source, path, errors, common);
}

/** Cross-checks that need the whole list: unique ids, declared captures, no self reference. */
function checkReferences(
    expectations: readonly (ScenarioExpectation | undefined)[],
    captureIds: ReadonlySet<string>,
    errors: Errors
): void {
    const seen = new Set<string>();
    for (const [index, expectation] of expectations.entries()) {
        if (expectation === undefined) {
            continue;
        }
        const path = `/expectations/${index}`;
        if (seen.has(expectation.id)) {
            fail(errors, `${path}/id`, `duplicate expectation id ${JSON.stringify(expectation.id)}`);
        }
        seen.add(expectation.id);
        if (!captureIds.has(expectation.capture)) {
            fail(errors, `${path}/capture`, `names undeclared capture ${JSON.stringify(expectation.capture)}`);
        }
        const reference = referenceOf(expectation);
        if (reference === undefined) {
            continue;
        }
        if (!captureIds.has(reference)) {
            fail(errors, `${path}/reference`, `names undeclared capture ${JSON.stringify(reference)}`);
        }
        if (reference === expectation.capture) {
            fail(errors, `${path}/reference`, 'must differ from the capture it checks');
        }
    }
}

/** The capture a `null` expectation compares with, or the export a `report` searches. */
export function referenceOf(expectation: ScenarioExpectation): string | undefined {
    if (expectation.kind === 'null' || expectation.kind === 'report') {
        return expectation.reference;
    }
    return undefined;
}

/**
 * Demo fixtures are dense and differ between passes, and the discontinuity detector has no measured
 * margin on such material: a real splice and plain musical content both clear its threshold by under
 * 1 dB. A pass or fail from it there would be close to a coin flip, so demo scenarios may only
 * `report` discontinuities. Pass/fail returns with a deterministic fixture whose margin is measured.
 */
export function checkDemoDiscontinuities(
    template: string,
    expectations: readonly ScenarioExpectation[],
    errors: Errors
): void {
    if (!template.startsWith('demo-')) {
        return;
    }
    for (const [index, expectation] of expectations.entries()) {
        if (expectation.kind === 'absent' && expectation.event === 'discontinuities') {
            fail(
                errors,
                `/expectations/${index}/event`,
                `discontinuities cannot pass or fail on the demo fixture ${template}; use kind "report" around the seam or withinBeats`
            );
        }
    }
}

export function parseExpectations(
    value: unknown,
    captureIds: ReadonlySet<string>,
    errors: Errors
): ScenarioExpectation[] | undefined {
    if (!Array.isArray(value)) {
        fail(errors, '/expectations', 'must be an array');
        return undefined;
    }
    const parsed = value.map((entry, index) => parseExpectation(entry, `/expectations/${index}`, errors));
    checkReferences(parsed, captureIds, errors);
    const complete: ScenarioExpectation[] = [];
    for (const expectation of parsed) {
        if (expectation === undefined) {
            return undefined;
        }
        complete.push(expectation);
    }
    return complete;
}
