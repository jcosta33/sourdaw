/**
 * Verdict for a Vitest JSON report and stderr stream. Three distinct silent-death shapes:
 *
 * 1. A collected spec that passed with zero assertions at all (#1893, #2077,
 *    #2352) — Vitest 4 already reds an empty file as a failed suite, but this
 *    still has to catch `passWithNoTests` and any reporter that records
 *    `status: "passed"` with an empty `assertionResults` array.
 * 2. A `-t` name filter that matches nothing (#2435). Vitest still records the
 *    file as `status: "passed"` with a non-empty `assertionResults` array —
 *    every entry is present but `status: "skipped"`. An empty-array check
 *    cannot see this; it has to count assertions whose status is neither
 *    `skipped` nor `todo` and fail when that count is zero across the whole
 *    run. A single deliberately-skipped spec among many passing ones must NOT
 *    fail the run — only a run that executed nothing at all does — so the
 *    count is taken across every collected file, not per file.
 *
 *    That whole-run boundary is a deliberate tradeoff, not an oversight: a
 *    stale or mistyped `-t` filter that zeroes out one target file while
 *    still matching a test in some other file leaves the run green, and the
 *    file that produced no evidence goes unreported. This is not fixable at
 *    file granularity — the JSON report gives no way to distinguish a
 *    deliberate `describe.skip` from a filter that missed an entire file,
 *    since both produce an identical shape — so the boundary stays at the
 *    whole run.
 * 3. A Vitest teardown timeout (#5104). Vitest prints worker-termination or
 *    close-timeout diagnostics to stderr and can still exit 0 after assertions
 *    pass, hiding leaked handles and hanging workers. The teardown-timeout
 *    helpers below detect those exact Vitest 5.1.0 stderr lines without
 *    unbounded buffering.
 */

import { StringDecoder } from 'node:string_decoder';

export type VitestJsonAssertionResult = {
    status: string;
    location?: { line: number; column: number };
};

export type VitestJsonTestResult = {
    name: string;
    status: string;
    assertionResults: readonly VitestJsonAssertionResult[];
    hasFileFailureMessage?: boolean;
};

export type VitestJsonReport = {
    success: boolean;
    numTotalTests: number;
    testResults: readonly VitestJsonTestResult[];
};

const NON_EXECUTED_ASSERTION_STATUSES = new Set(['skipped', 'todo']);

function isExecutedAssertion(assertion: VitestJsonAssertionResult): boolean {
    return !NON_EXECUTED_ASSERTION_STATUSES.has(assertion.status);
}

export function executedAssertionCount(report: VitestJsonReport): number {
    return report.testResults.reduce(
        (total, file) => total + file.assertionResults.filter(isExecutedAssertion).length,
        0
    );
}

export function silentZeroCollectedFiles(report: VitestJsonReport): string[] {
    return report.testResults
        .filter((file) => file.status === 'passed' && file.assertionResults.length === 0)
        .map((file) => file.name)
        .sort((left, right) => left.localeCompare(right));
}

export function formatSilentZeroCollectionFailure(paths: readonly string[]): string {
    return `silent zero-test collection: ${paths.join('; ')}`;
}

/**
 * True when the run collected at least one file but executed zero assertions
 * across all of them — the shape a `-t` filter matching nothing produces.
 * Distinct from `silentZeroCollectedFiles`: that catches a file reported with
 * an empty `assertionResults` array; this catches a run whose assertions are
 * all present but `skipped`/`todo`. The two are different reporter shapes and
 * are kept as separate predicates so the failure message names which one hit.
 */
export function silentZeroExecutedAssertions(report: VitestJsonReport): boolean {
    return report.testResults.length > 0 && executedAssertionCount(report) === 0;
}

export function formatZeroExecutedAssertionsFailure(report: VitestJsonReport): string {
    const fileNames = report.testResults.map((file) => file.name).sort((left, right) => left.localeCompare(right));
    return `zero executed assertions across the run, collected but none ran (every assertion was skipped or todo — check a -t/--testNamePattern filter, or an all-todo file): ${fileNames.join('; ')}`;
}

export function readVitestJsonReport(source: string): VitestJsonReport {
    const parsed: unknown = JSON.parse(source);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError('vitest JSON report must be an object');
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.success !== 'boolean' || typeof record.numTotalTests !== 'number') {
        throw new TypeError('vitest JSON report is missing success or numTotalTests');
    }
    if (!Array.isArray(record.testResults)) {
        throw new TypeError('vitest JSON report is missing testResults');
    }
    const testResults = record.testResults.map((entry, index) => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new TypeError(`vitest JSON testResults[${index}] must be an object`);
        }
        const file = entry as Record<string, unknown>;
        if (typeof file.name !== 'string' || typeof file.status !== 'string') {
            throw new TypeError(`vitest JSON testResults[${index}] is missing name or status`);
        }
        if (!Array.isArray(file.assertionResults)) {
            throw new TypeError(`vitest JSON testResults[${index}] is missing assertionResults`);
        }
        const assertionResults = file.assertionResults.map((assertion, assertionIndex) => {
            if (assertion === null || typeof assertion !== 'object' || Array.isArray(assertion)) {
                throw new TypeError(
                    `vitest JSON testResults[${index}].assertionResults[${assertionIndex}] must be an object`
                );
            }
            const assertionRecord = assertion as Record<string, unknown>;
            if (typeof assertionRecord.status !== 'string') {
                throw new TypeError(
                    `vitest JSON testResults[${index}].assertionResults[${assertionIndex}] is missing status`
                );
            }
            const location = assertionRecord.location;
            if (location !== null && typeof location === 'object' && !Array.isArray(location)) {
                const point = location as Record<string, unknown>;
                if (
                    Number.isSafeInteger(point.line) &&
                    Number.isSafeInteger(point.column) &&
                    typeof point.line === 'number' &&
                    point.line > 0 &&
                    typeof point.column === 'number' &&
                    point.column > 0
                ) {
                    return { status: assertionRecord.status, location: { line: point.line, column: point.column } };
                }
            }
            return { status: assertionRecord.status };
        });
        return {
            name: file.name,
            status: file.status,
            hasFileFailureMessage: typeof file.message === 'string' && file.message.length > 0,
            assertionResults,
        };
    });
    return {
        success: record.success,
        numTotalTests: record.numTotalTests,
        testResults,
    };
}

const MAX_TEARDOWN_LINE_CHARS = 16_384;
const MAX_TEARDOWN_DIAGNOSTICS = 8;
const MAX_TEARDOWN_SUMMARY_CHARS = 256;

const TEARDOWN_TIMEOUT_PATTERNS: readonly RegExp[] = [
    /^\[vitest-pool\]: Timeout terminating \S+ worker for test files .+\.$/,
    /^\[vitest-pool\]: Failed to terminate \S+ worker for test files .+?\.(?: |$)/,
    /^close timed out after \d+ms$/,
    /^Tests closed successfully but something prevents (?:Vite server|(?:[2-9]|[1-9]\d+) Vite servers|the main process) from exiting$/,
];

function stripAnsiCsi(input: string): string {
    let output = '';
    let index = 0;
    while (index < input.length) {
        if (input.charCodeAt(index) === 0x1b && input.charCodeAt(index + 1) === 0x5b) {
            let cursor = index + 2;
            while (cursor < input.length) {
                const code = input.charCodeAt(cursor);
                if (code >= 0x30 && code <= 0x3f) {
                    cursor += 1;
                    continue;
                }
                break;
            }
            while (cursor < input.length) {
                const code = input.charCodeAt(cursor);
                if (code >= 0x20 && code <= 0x2f) {
                    cursor += 1;
                    continue;
                }
                break;
            }
            const finalCode = input.charCodeAt(cursor);
            if (cursor < input.length && finalCode >= 0x40 && finalCode <= 0x7e) {
                index = cursor + 1;
                continue;
            }
        }
        output += input[index];
        index += 1;
    }
    return output;
}

function summarizeTeardownLine(input: string): string {
    let scrubbed = '';
    for (let index = 0; index < input.length; index += 1) {
        const code = input.charCodeAt(index);
        scrubbed += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : input[index];
    }
    return scrubbed.replaceAll(/ +/g, ' ').trim().slice(0, MAX_TEARDOWN_SUMMARY_CHARS);
}

export function matchVitestTeardownTimeoutLine(line: string): string | undefined {
    const withoutCr = line.endsWith('\r') ? line.slice(0, -1) : line;
    const plain = stripAnsiCsi(withoutCr);
    for (const pattern of TEARDOWN_TIMEOUT_PATTERNS) {
        if (pattern.test(plain)) {
            return summarizeTeardownLine(plain);
        }
    }
    return undefined;
}

export type VitestTeardownTimeoutTracker = {
    push(chunk: string | Uint8Array): void;
    finish(): readonly string[];
};

export function createVitestTeardownTimeoutTracker(): VitestTeardownTimeoutTracker {
    const decoder = new StringDecoder('utf8');
    const seen = new Set<string>();
    const diagnostics: string[] = [];
    let pending = '';
    let discardingLine = false;
    let sawCarriageReturn = false;
    let finished = false;

    const commitLine = (): void => {
        if (!discardingLine && pending.length > 0 && diagnostics.length < MAX_TEARDOWN_DIAGNOSTICS) {
            const matched = matchVitestTeardownTimeoutLine(pending);
            if (matched !== undefined && !seen.has(matched)) {
                seen.add(matched);
                diagnostics.push(matched);
            }
        }
        pending = '';
        discardingLine = false;
    };

    const appendSegment = (segment: string): void => {
        if (discardingLine) {
            return;
        }
        if (pending.length + segment.length > MAX_TEARDOWN_LINE_CHARS) {
            pending = '';
            discardingLine = true;
            return;
        }
        pending += segment;
    };

    const consumeText = (text: string): void => {
        let start = 0;
        for (let index = 0; index < text.length; index += 1) {
            const code = text.charCodeAt(index);
            if (code !== 0x0d && code !== 0x0a) {
                sawCarriageReturn = false;
                continue;
            }
            if (index > start) {
                appendSegment(text.slice(start, index));
            }
            if (code === 0x0a && sawCarriageReturn) {
                sawCarriageReturn = false;
            } else {
                commitLine();
                sawCarriageReturn = code === 0x0d;
            }
            start = index + 1;
        }
        if (start < text.length) {
            appendSegment(text.slice(start));
        }
    };

    return {
        push(chunk: string | Uint8Array): void {
            if (finished) {
                return;
            }
            const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
            if (text.length > 0) {
                consumeText(text);
            }
        },
        finish(): readonly string[] {
            if (!finished) {
                finished = true;
                const tail = decoder.end();
                if (tail.length > 0) {
                    consumeText(tail);
                }
                commitLine();
            }
            return [...diagnostics];
        },
    };
}

export function formatVitestTeardownTimeoutFailure(
    report: VitestJsonReport | undefined,
    diagnostics: readonly string[]
): string {
    const detail = diagnostics.join('; ');
    if (report === undefined) {
        return `vitest teardown timeout: Vitest process teardown was incomplete: ${detail}`;
    }
    const executed = executedAssertionCount(report);
    if (report.success) {
        return `vitest teardown timeout: assertions passed (${executed} executed), but Vitest process teardown was incomplete: ${detail}`;
    }
    return `vitest teardown timeout: assertions reported failure (${executed} executed), and Vitest process teardown was incomplete: ${detail}`;
}
