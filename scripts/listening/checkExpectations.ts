import { checkChange, checkStep } from './automationExpectation';
import { beatRangeSeconds, captureTimeline } from './beatWindow';
import { formatTimestamp, isRecord } from './dsp';
import { describeBeatReport, describeReport } from './reportExpectation';

import type { ListenReport } from './analyze';
import type { AutomationResult } from './automationMetrics';
import type { NonFiniteMetrics } from './nonFiniteMetrics';
import type { PeriodicResult } from './periodic';
import type { ReferenceEvents } from './reportExpectation';
import type { AbsentEvent, Scenario, ScenarioExpectation } from './scenarioTypes';

export type ExpectationStatus = 'pass' | 'fail' | 'not-applicable' | 'informational';

export type ExpectationResult = {
    id: string;
    kind: ScenarioExpectation['kind'];
    /**
     * A not-applicable expectation proved nothing either way; an informational one (`report`)
     * only lists events. Neither counts as pass or fail.
     */
    status: ExpectationStatus;
    /** True only for status `pass`; kept for consumers that read a boolean. */
    passed: boolean;
    message: string;
    timestamps: number[];
};

export type CheckExtras = {
    /** Set when the CLI got a `--reference` capture; `null` expectations need it. */
    referenceCaptureId?: string | undefined;
    /** Periodic analysis per expectation id, computed by the caller from the capture samples. */
    periodic?: Readonly<Record<string, PeriodicResult>>;
    /** `change` and `step` measurements per expectation id, computed by the caller from the capture samples. */
    automation?: Readonly<Record<string, AutomationResult>>;
    /** Seconds into the capture at which the runner pressed Play; `aroundSeam` windows count from it. */
    playStartSeconds?: number | undefined;
    /**
     * Names the engine that was not native while the capture played. A `null` expectation
     * compares the capture with a native export, so with this set it is not applicable.
     */
    nonNativeEngine?: string | undefined;
    /** Events of the reference export, which `report` expectations search at the same approximate position. */
    referenceEvents?: ReferenceEvents | undefined;
};

type Check = Pick<ExpectationResult, 'passed' | 'message' | 'timestamps'> & {
    notApplicable?: true;
    informational?: true;
};

/** Results that count toward the verdict: everything except not-applicable and informational. */
export function applicableResults(results: readonly ExpectationResult[]): ExpectationResult[] {
    return results.filter((result) => result.status === 'pass' || result.status === 'fail');
}

/** 0 when every applicable expectation passed; 1 when one failed or none was applicable. */
export function verdictExitCode(results: readonly ExpectationResult[]): 0 | 1 {
    const applicable = applicableResults(results);
    if (results.length > 0 && applicable.length === 0) {
        return 1;
    }
    return applicable.every((result) => result.status === 'pass') ? 0 : 1;
}

/** The line to print when the capture has expectations but none was applicable, else null. */
export function noApplicableMessage(results: readonly ExpectationResult[]): string | null {
    if (results.length > 0 && applicableResults(results).length === 0) {
        return 'no applicable expectations: every expectation for this capture was not applicable or informational';
    }
    return null;
}

const STATUS_LABELS: Record<ExpectationStatus, string> = {
    pass: 'PASS',
    fail: 'FAIL',
    'not-applicable': 'N/A',
    informational: 'INFO',
};

export function statusLabel(status: ExpectationStatus): string {
    return STATUS_LABELS[status];
}

const EVENT_LABELS: Record<AbsentEvent, string> = {
    clicks: 'clicks',
    discontinuities: 'discontinuities',
    silenceGaps: 'silence gaps',
    clipping: 'clipping runs',
    nonFinite: 'non-finite sample runs',
};

/**
 * Built-in verdict for broken audio: NaN or infinite samples fail every capture, with or
 * without a scenario, because no level, null or click measure of such a capture can be trusted.
 */
export function nonFiniteResult(report: ListenReport): ExpectationResult | null {
    return failNonFinite('no-non-finite-samples', report.nonFinite);
}

/** The same verdict for a `--reference` file: nothing compared with broken audio can be trusted. */
export function nonFiniteReferenceResult(metrics: NonFiniteMetrics): ExpectationResult | null {
    return failNonFinite('no-non-finite-reference-samples', metrics);
}

function failNonFinite(id: string, { count, samples, events }: NonFiniteMetrics): ExpectationResult | null {
    if (count === 0) {
        return null;
    }
    const listed = events.map((entry) => entry.timeSeconds);
    return {
        id,
        kind: 'absent',
        status: 'fail',
        passed: false,
        message: `${id}: ${samples} non-finite sample(s) in ${count} run(s) at ${describeTimes(listed)}`,
        timestamps: listed,
    };
}

export function readMetric(report: ListenReport, path: string): number | null {
    let current: unknown = report;
    for (const key of path.split('.')) {
        if (!isRecord(current)) {
            return null;
        }
        current = current[key];
    }
    return typeof current === 'number' && Number.isFinite(current) ? current : null;
}

function describeTimes(times: readonly number[]): string {
    return times.map(formatTimestamp).join(', ');
}

function checkThreshold(expectation: Extract<ScenarioExpectation, { kind: 'threshold' }>, report: ListenReport): Check {
    const observed = readMetric(report, expectation.metric);
    const label = `${expectation.id}: ${expectation.metric}`;
    if (observed === null) {
        return { passed: false, message: `${label} is not available for this capture`, timestamps: [] };
    }
    const { min, max } = expectation;
    if (min !== undefined && observed < min) {
        return {
            passed: false,
            message: `${label} = ${observed.toFixed(3)} is below the minimum ${min}`,
            timestamps: [],
        };
    }
    if (max !== undefined && observed > max) {
        return {
            passed: false,
            message: `${label} = ${observed.toFixed(3)} is above the maximum ${max}`,
            timestamps: [],
        };
    }
    return { passed: true, message: `${label} = ${observed.toFixed(3)} is within bounds`, timestamps: [] };
}

/** A listed event's start and end in seconds; clicks and discontinuities are instants. */
type EventSpan = { start: number; end: number };

function eventSpans(report: ListenReport, event: AbsentEvent): EventSpan[] {
    if (event === 'clicks') {
        return report.clicks.events.map((entry) => ({ start: entry.timeSeconds, end: entry.timeSeconds }));
    }
    if (event === 'discontinuities') {
        return report.discontinuities.events.map((entry) => ({ start: entry.timeSeconds, end: entry.timeSeconds }));
    }
    if (event === 'silenceGaps') {
        return report.silenceGaps.events.map((entry) => ({
            start: entry.startSeconds,
            end: entry.startSeconds + entry.durationSeconds,
        }));
    }
    if (event === 'nonFinite') {
        return report.nonFinite.events.map((entry) => ({
            start: entry.timeSeconds,
            end: entry.timeSeconds + entry.durationSeconds,
        }));
    }
    return report.clipping.events.map((entry) => ({
        start: entry.timeSeconds,
        end: entry.timeSeconds + entry.samples / report.sampleRate,
    }));
}

/** An event counts in a window when any part of it lies inside, not only its start. */
function overlaps(span: EventSpan, range: readonly [number, number]): boolean {
    return span.start <= range[1] && span.end >= range[0];
}

/** The report's total count for an event, which exceeds the listed events when the list was capped. */
function totalCount(report: ListenReport, event: AbsentEvent): number {
    if (event === 'clicks') {
        return report.clicks.count;
    }
    if (event === 'discontinuities') {
        return report.discontinuities.count;
    }
    if (event === 'silenceGaps') {
        return report.silenceGaps.count;
    }
    if (event === 'nonFinite') {
        return report.nonFinite.count;
    }
    return report.clipping.count;
}

/**
 * Event lists in the report are capped, so only the listed events can be placed in time.
 * Without a range the report's total count decides. With a range, a truncated list that
 * shows nothing in range cannot prove absence and fails.
 */
function seamRange(
    expectation: Extract<ScenarioExpectation, { kind: 'absent' }>,
    extras: CheckExtras
): [number, number] | string | undefined {
    const seam = expectation.aroundSeam;
    if (seam === undefined) {
        return expectation.withinSeconds;
    }
    if (extras.playStartSeconds === undefined) {
        return `${expectation.id}: the Play time of the capture is unknown, so the seam window cannot be placed`;
    }
    const centre = extras.playStartSeconds + (seam.index * seam.periodBeats * 60) / seam.bpm;
    return [Math.max(0, centre - seam.halfWidthSeconds), centre + seam.halfWidthSeconds];
}

function checkAbsent(
    expectation: Extract<ScenarioExpectation, { kind: 'absent' }>,
    report: ListenReport,
    extras: CheckExtras
): Check {
    const range = seamRange(expectation, extras);
    if (typeof range === 'string') {
        return { passed: false, message: range, timestamps: [] };
    }
    const spans = eventSpans(report, expectation.event);
    const listed = spans.map((span) => span.start);
    const total = totalCount(report, expectation.event);
    const truncated = total > listed.length;
    const label = EVENT_LABELS[expectation.event];
    if (range === undefined) {
        if (total === 0) {
            return { passed: true, message: `${expectation.id}: no ${label}`, timestamps: [] };
        }
        const note = truncated ? ` (${listed.length} listed)` : '';
        return {
            passed: false,
            message: `${expectation.id}: ${total} ${label}${note} at ${describeTimes(listed)}`,
            timestamps: listed,
        };
    }
    const times = spans.filter((span) => overlaps(span, range)).map((span) => span.start);
    const scope = ` within ${formatTimestamp(range[0])}-${formatTimestamp(range[1])}`;
    if (times.length === 0 && truncated) {
        return {
            passed: false,
            message: `${expectation.id}: event list truncated (${listed.length} of ${total} ${label} listed); cannot prove absence in range${scope}`,
            timestamps: [],
        };
    }
    if (times.length === 0) {
        return { passed: true, message: `${expectation.id}: no ${label}${scope}`, timestamps: [] };
    }
    return {
        passed: false,
        message: `${expectation.id}: ${times.length} ${label}${scope} at ${describeTimes(times)}`,
        timestamps: times,
    };
}

function checkNull(
    expectation: Extract<ScenarioExpectation, { kind: 'null' }>,
    report: ListenReport,
    extras: CheckExtras
): Check {
    if (extras.nonNativeEngine !== undefined) {
        return {
            passed: false,
            notApplicable: true,
            message: `${expectation.id}: not applicable: cross-engine comparison (${extras.nonNativeEngine} live vs native export)`,
            timestamps: [],
        };
    }
    const comparison = report.comparison;
    if (comparison === null) {
        return {
            passed: false,
            message: `${expectation.id}: no reference supplied (pass --reference with the "${expectation.reference}" capture)`,
            timestamps: [],
        };
    }
    if (extras.referenceCaptureId === undefined) {
        return {
            passed: false,
            message: `${expectation.id}: the reference capture id is unknown (pass --reference-capture ${expectation.reference})`,
            timestamps: [],
        };
    }
    if (extras.referenceCaptureId !== expectation.reference) {
        return {
            passed: false,
            message: `${expectation.id}: reference is capture "${extras.referenceCaptureId}", expected "${expectation.reference}"`,
            timestamps: [],
        };
    }
    const strict = expectation.strict === true;
    if (strict && comparison.lagSamples !== 0) {
        return {
            passed: false,
            message: `${expectation.id}: strict null needs lag 0 but the captures align at ${comparison.lagSamples} samples (${(comparison.lagSeconds * 1000).toFixed(3)} ms)`,
            timestamps: [],
        };
    }
    const gainMatched = expectation.gainMatched === true;
    let observed = comparison.nullResidualDb;
    let kind = 'null residual';
    if (strict) {
        observed = comparison.strictNullResidualDb;
        kind = `strict null residual (length difference ${comparison.lengthDifferenceSamples} samples)`;
    } else if (gainMatched) {
        observed = comparison.gainMatchedResidualDb;
        kind = 'gain-matched residual';
    }
    // Negated so a NaN residual (non-finite samples) fails instead of comparing false.
    if (!(observed <= expectation.maxResidualDb)) {
        const worst = comparison.worstWindow;
        const where = worst === null ? '' : `; worst window at ${formatTimestamp(worst.startSeconds)}`;
        return {
            passed: false,
            message: `${expectation.id}: ${kind} ${observed.toFixed(2)} dB exceeds ${expectation.maxResidualDb} dB${where}`,
            timestamps: worst === null ? [] : [worst.startSeconds],
        };
    }
    return {
        passed: true,
        message: `${expectation.id}: ${kind} ${observed.toFixed(2)} dB is within ${expectation.maxResidualDb} dB`,
        timestamps: [],
    };
}

function checkPeriodic(
    expectation: Extract<ScenarioExpectation, { kind: 'periodic' }>,
    report: ListenReport,
    extras: CheckExtras
): Check {
    if (report.nonFinite.samples > 0) {
        const reason = 'the capture holds non-finite samples, so its periods cannot be compared';
        return { passed: false, message: `${expectation.id}: ${reason}`, timestamps: [] };
    }
    const result = extras.periodic?.[expectation.id];
    if (result === undefined) {
        return { passed: false, message: `${expectation.id}: periodic analysis was not run`, timestamps: [] };
    }
    if (result.iterations.length === 0) {
        return { passed: false, message: `${expectation.id}: capture is shorter than two periods`, timestamps: [] };
    }
    const failing = result.iterations.filter((entry) => !(entry.residualDb <= expectation.maxResidualDb));
    if (failing.length === 0) {
        return {
            passed: true,
            message: `${expectation.id}: ${result.iterations.length} periods repeat within ${expectation.maxResidualDb} dB`,
            timestamps: [],
        };
    }
    const details = failing.map(
        (entry) => `${formatTimestamp(entry.startSeconds)} (${entry.residualDb.toFixed(2)} dB)`
    );
    return {
        passed: false,
        message: `${expectation.id}: ${failing.length} periods differ from the next by more than ${expectation.maxResidualDb} dB at ${details.join(', ')}`,
        timestamps: failing.map((entry) => entry.startSeconds),
    };
}

function listReport(
    expectation: Extract<ScenarioExpectation, { kind: 'report' }>,
    scenario: Scenario,
    report: ListenReport,
    extras: CheckExtras
): Check {
    if (expectation.withinBeats === undefined) {
        const listed = describeReport(expectation, report, extras.playStartSeconds, extras.referenceEvents);
        return { passed: false, informational: true, ...listed };
    }
    const { from, to } = expectation.withinBeats;
    const timeline = captureTimeline(scenario.steps, expectation.capture);
    const window = beatRangeSeconds([from, to], scenario.fixture.template, timeline);
    return { passed: false, informational: true, ...describeBeatReport(expectation, report, window) };
}

function checkOne(
    expectation: ScenarioExpectation,
    scenario: Scenario,
    report: ListenReport,
    extras: CheckExtras
): Check {
    if (expectation.kind === 'threshold') {
        return checkThreshold(expectation, report);
    }
    if (expectation.kind === 'absent') {
        return checkAbsent(expectation, report, extras);
    }
    if (expectation.kind === 'report') {
        return listReport(expectation, scenario, report, extras);
    }
    if (expectation.kind === 'change') {
        return checkChange(expectation, extras.automation?.[expectation.id]);
    }
    if (expectation.kind === 'step') {
        return checkStep(expectation, extras.automation?.[expectation.id]);
    }
    if (expectation.kind === 'null') {
        return checkNull(expectation, report, extras);
    }
    return checkPeriodic(expectation, report, extras);
}

function statusOf(check: Check): ExpectationStatus {
    if (check.informational === true) {
        return 'informational';
    }
    if (check.notApplicable === true) {
        return 'not-applicable';
    }
    return check.passed ? 'pass' : 'fail';
}

/** Evaluates every expectation that targets `captureId`. */
export function checkExpectations(
    scenario: Scenario,
    captureId: string,
    report: ListenReport,
    extras: CheckExtras = {}
): ExpectationResult[] {
    return scenario.expectations
        .filter((expectation) => expectation.capture === captureId)
        .map((expectation) => {
            const checked = checkOne(expectation, scenario, report, extras);
            const { passed, message, timestamps } = checked;
            return {
                id: expectation.id,
                kind: expectation.kind,
                status: statusOf(checked),
                passed,
                message,
                timestamps,
            };
        });
}
