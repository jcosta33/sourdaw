import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import type { VitestJsonReport } from './vitestZeroTestReport.ts';

export const NIGHTLY_UNIT_FAILURES_ARTIFACT = 'nightly-unit-failures-v1';
export const NIGHTLY_UNIT_FAILURES_FILE = 'nightly-unit-failures.json';
export const UNIT_FAILURE_SHARD_DIRECTORY = 'unit-failure-shard';
export const UNIT_FAILURE_WORKER_JSON = 'failures.json';
export const UNIT_FAILURE_REPORT_FILE_ENV = 'SOURDAW_UNIT_FAILURE_REPORT_FILE';
export const UNIT_FAILURE_PARTIAL_ENV = 'SOURDAW_UNIT_FAILURE_PARTIAL';
export const MAX_UNIT_FAILURE_ARTIFACT_BYTES = 1024 * 1024;
export const MAX_UNIT_FAILURE_ENTRIES = 500;
export const SUITE_FAILURE_CASE_NAME = '<suite failure>';

export type UnitFailureEntry = { file: string; testCase: string };
export type WorkerUnitFailureReport = { version: 1; completed: boolean; failures: UnitFailureEntry[] };
export type UnitFailureShardPacket = {
    version: 1;
    revision: string;
    runId: string;
    attempt: string;
    shard: number;
    shardCount: number;
    completed: boolean;
    failures: UnitFailureEntry[];
};
export type NightlyUnitFailureSummary = {
    version: 1;
    runId: number;
    attempt: number;
    headSha: string;
    complete: boolean;
    expectedShards: number;
    completedShards: number[];
    failures: UnitFailureEntry[];
};
export type UnitFailureBaseline =
    | { kind: 'available'; runId: number; headSha: string; summary: NightlyUnitFailureSummary }
    | { kind: 'unavailable'; reason: string };
export type UnitFailureDelta = {
    newFailures: UnitFailureEntry[];
    stillFailing: UnitFailureEntry[];
    repaired: UnitFailureEntry[];
};

const VALID_FILE_PATTERN = /^[A-Za-z0-9._/@ -]+$/;
const VALID_SHA40_PATTERN = /^[0-9a-f]{40}$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

function stripAnsiCsi(input: string): string {
    let output = '';
    for (let index = 0; index < input.length; index += 1) {
        if (input.charCodeAt(index) === 0x1b && input.charCodeAt(index + 1) === 0x5b) {
            let cursor = index + 2;
            while (cursor < input.length && input.charCodeAt(cursor) >= 0x30 && input.charCodeAt(cursor) <= 0x3f) {
                cursor += 1;
            }
            while (cursor < input.length && input.charCodeAt(cursor) >= 0x20 && input.charCodeAt(cursor) <= 0x2f) {
                cursor += 1;
            }
            if (cursor < input.length && input.charCodeAt(cursor) >= 0x40 && input.charCodeAt(cursor) <= 0x7e) {
                index = cursor;
                continue;
            }
        }
        output += input.charAt(index);
    }
    return output;
}

function sanitizeInlineText(raw: string, maxLength: number, fallback: string): string {
    const plain = stripAnsiCsi(raw);
    let scrubbed = '';
    for (let index = 0; index < plain.length; index += 1) {
        const code = plain.charCodeAt(index);
        const ch = plain.charAt(index);
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
            scrubbed += ' ';
        } else if (ch === '`') {
            scrubbed += "'";
        } else {
            scrubbed += ch;
        }
    }
    const collapsed = scrubbed.replaceAll(/\s+/g, ' ').trim().slice(0, maxLength).trimEnd();
    return collapsed.length === 0 ? fallback : collapsed;
}

export function sanitizeUnitFailureFile(raw: string, cwd?: string): string | undefined {
    if (raw.includes('\0')) {
        return undefined;
    }
    let normalized = raw.replaceAll('\\', '/');
    if (cwd !== undefined) {
        normalized = relative(resolve(cwd), resolve(cwd, normalized)).replaceAll('\\', '/');
    }
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2);
    }
    if (normalized.length === 0 || normalized.length > 256 || normalized.startsWith('/')) {
        return undefined;
    }
    if (!VALID_FILE_PATTERN.test(normalized)) {
        return undefined;
    }
    return normalized.split('/').some((seg) => seg === '' || seg === '.' || seg === '..') ? undefined : normalized;
}

export function sanitizeUnitFailureTestCase(raw: string): string {
    return sanitizeInlineText(raw, 200, '<unnamed test>');
}

function compareEntries(left: UnitFailureEntry, right: UnitFailureEntry): number {
    if (left.file !== right.file) {
        return left.file < right.file ? -1 : 1;
    }
    if (left.testCase !== right.testCase) {
        return left.testCase < right.testCase ? -1 : 1;
    }
    return 0;
}

function entryKey(entry: UnitFailureEntry): string {
    return `${entry.file}\0${entry.testCase}`;
}

export function normalizeUnitFailureEntries(
    entries: readonly UnitFailureEntry[],
    maxEntries = MAX_UNIT_FAILURE_ENTRIES
): UnitFailureEntry[] {
    const deduped = new Map<string, UnitFailureEntry>();
    for (const entry of entries) {
        const file = sanitizeUnitFailureFile(entry.file);
        if (file === undefined) {
            continue;
        }
        const normalized: UnitFailureEntry = { file, testCase: sanitizeUnitFailureTestCase(entry.testCase) };
        const key = entryKey(normalized);
        if (!deduped.has(key)) {
            deduped.set(key, normalized);
        }
    }
    return [...deduped.values()].sort(compareEntries).slice(0, Math.max(0, maxEntries));
}

export function extractUnitFailuresFromVitestReport(report: VitestJsonReport, cwd: string): UnitFailureEntry[] {
    const entries: UnitFailureEntry[] = [];
    for (const file of report.testResults) {
        const sanitizedFile = sanitizeUnitFailureFile(file.name, cwd);
        if (sanitizedFile === undefined) {
            continue;
        }
        let hasFailedAssertion = false;
        for (const assertion of file.assertionResults) {
            if (assertion.status !== 'failed') {
                continue;
            }
            hasFailedAssertion = true;
            const fullName = typeof assertion.fullName === 'string' ? assertion.fullName.trim() : '';
            const parts = (assertion.ancestorTitles ?? [])
                .map((part) => part.trim())
                .filter((part) => part.length > 0);
            const title = (assertion.title ?? '').trim();
            if (title.length > 0) {
                parts.push(title);
            }
            entries.push({
                file: sanitizedFile,
                testCase: sanitizeUnitFailureTestCase(fullName.length > 0 ? fullName : parts.join(' > ')),
            });
        }
        if (file.status === 'failed' && (file.hasFileFailureMessage === true || !hasFailedAssertion)) {
            entries.push({ file: sanitizedFile, testCase: SUITE_FAILURE_CASE_NAME });
        }
    }
    return normalizeUnitFailureEntries(entries);
}

export function writeUnitFailureReportFile(
    env: NodeJS.ProcessEnv,
    cwd: string,
    report: VitestJsonReport | undefined,
    completed: boolean
): void {
    const target = env[UNIT_FAILURE_REPORT_FILE_ENV];
    if (target === undefined || target.length === 0) {
        return;
    }
    const payload: WorkerUnitFailureReport = {
        version: 1,
        completed: completed && env[UNIT_FAILURE_PARTIAL_ENV] !== '1' && report !== undefined,
        failures: report === undefined ? [] : extractUnitFailuresFromVitestReport(report, cwd),
    };
    try {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, JSON.stringify(payload), { mode: 0o600 });
    } catch (error) {
        console.error(
            `vitest unit failure report could not be written: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return undefined;
    }
    return Object.fromEntries(Object.entries(value));
}

function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
    if (raw.length === 0 || Buffer.byteLength(raw) > MAX_UNIT_FAILURE_ARTIFACT_BYTES) {
        return undefined;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        if (error instanceof SyntaxError) {
            return undefined;
        }
        throw error;
    }
    return asRecord(parsed);
}

function parseFailuresArray(value: unknown): UnitFailureEntry[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }
    const entries: UnitFailureEntry[] = [];
    for (const item of value) {
        const record = asRecord(item);
        if (record === undefined || typeof record.file !== 'string' || typeof record.testCase !== 'string') {
            return undefined;
        }
        entries.push({ file: record.file, testCase: record.testCase });
    }
    return normalizeUnitFailureEntries(entries);
}

function isSafeIntInRange(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isSha40(value: unknown): value is string {
    return typeof value === 'string' && VALID_SHA40_PATTERN.test(value);
}

function isPositiveIntString(value: unknown): value is string {
    return typeof value === 'string' && POSITIVE_INT_PATTERN.test(value);
}

export function parseWorkerUnitFailureReport(raw: string): WorkerUnitFailureReport | undefined {
    const rec = parseJsonRecord(raw);
    if (rec === undefined || rec.version !== 1 || typeof rec.completed !== 'boolean') {
        return undefined;
    }
    const failures = parseFailuresArray(rec.failures);
    return failures === undefined ? undefined : { version: 1, completed: rec.completed, failures };
}

export function parseUnitFailureShardPacket(raw: string): UnitFailureShardPacket | undefined {
    const rec = parseJsonRecord(raw);
    if (rec === undefined) {
        return undefined;
    }
    const { version, revision, runId, attempt, shardCount, shard, completed, failures: rawFailures } = rec;
    if (version !== 1 || !isSha40(revision) || !isPositiveIntString(runId) || !isPositiveIntString(attempt)) {
        return undefined;
    }
    if (!isSafeIntInRange(shardCount, 1, 32) || !isSafeIntInRange(shard, 1, shardCount)) {
        return undefined;
    }
    if (typeof completed !== 'boolean') {
        return undefined;
    }
    const failures = parseFailuresArray(rawFailures);
    if (failures === undefined) {
        return undefined;
    }
    return { version: 1, revision, runId, attempt, shard, shardCount, completed, failures };
}

export function parseNightlyUnitFailureSummary(raw: string): NightlyUnitFailureSummary | undefined {
    const rec = parseJsonRecord(raw);
    if (rec === undefined) {
        return undefined;
    }
    const {
        version,
        runId,
        attempt,
        headSha,
        complete,
        expectedShards,
        completedShards: rawShards,
        failures: rawFailures,
    } = rec;
    if (version !== 1 || !isSafeIntInRange(runId, 1) || !isSafeIntInRange(attempt, 1) || !isSha40(headSha)) {
        return undefined;
    }
    if (typeof complete !== 'boolean' || !isSafeIntInRange(expectedShards, 1, 32) || !Array.isArray(rawShards)) {
        return undefined;
    }
    const completedShardsSet = new Set<number>();
    for (const shard of rawShards) {
        if (!isSafeIntInRange(shard, 1, expectedShards)) {
            return undefined;
        }
        completedShardsSet.add(shard);
    }
    const failures = parseFailuresArray(rawFailures);
    if (failures === undefined) {
        return undefined;
    }
    const completedShards = [...completedShardsSet].sort((left, right) => left - right);
    return { version: 1, runId, attempt, headSha, complete, expectedShards, completedShards, failures };
}

export function mergeUnitFailureShards(params: {
    runId: number;
    attempt: number;
    headSha: string;
    expectedShards: number;
    packets: readonly UnitFailureShardPacket[];
}): NightlyUnitFailureSummary {
    const expectedRunId = String(params.runId);
    const expectedAttempt = String(params.attempt);
    const packetsByShard = new Map<number, UnitFailureShardPacket[]>();
    for (const packet of params.packets) {
        const sameRun =
            packet.runId === expectedRunId && packet.attempt === expectedAttempt && packet.revision === params.headSha;
        if (!sameRun || packet.shardCount !== params.expectedShards) {
            continue;
        }
        if (packet.shard < 1 || packet.shard > params.expectedShards) {
            continue;
        }
        const existing = packetsByShard.get(packet.shard) ?? [];
        existing.push(packet);
        packetsByShard.set(packet.shard, existing);
    }
    const completedShards: number[] = [];
    const allFailures: UnitFailureEntry[] = [];
    for (const [shardIndex, shardPackets] of packetsByShard.entries()) {
        for (const packet of shardPackets) {
            allFailures.push(...packet.failures);
        }
        if (shardPackets.length === 1 && shardPackets[0]?.completed === true) {
            completedShards.push(shardIndex);
        }
    }
    completedShards.sort((left, right) => left - right);
    return {
        version: 1,
        runId: params.runId,
        attempt: params.attempt,
        headSha: params.headSha,
        complete: completedShards.length === params.expectedShards,
        expectedShards: params.expectedShards,
        completedShards,
        failures: normalizeUnitFailureEntries(allFailures),
    };
}

export function classifyUnitFailureDelta(
    previous: readonly UnitFailureEntry[],
    current: readonly UnitFailureEntry[]
): UnitFailureDelta {
    const normalizedPrevious = normalizeUnitFailureEntries(previous);
    const normalizedCurrent = normalizeUnitFailureEntries(current);
    const previousKeys = new Set(normalizedPrevious.map(entryKey));
    const currentKeys = new Set(normalizedCurrent.map(entryKey));
    return {
        newFailures: normalizedCurrent.filter((entry) => !previousKeys.has(entryKey(entry))),
        stillFailing: normalizedCurrent.filter((entry) => previousKeys.has(entryKey(entry))),
        repaired: normalizedPrevious.filter((entry) => !currentKeys.has(entryKey(entry))),
    };
}

export function formatCommitRange(previousSha: string, currentSha: string): { shortRange: string; compareUrl: string } {
    if (!VALID_SHA40_PATTERN.test(previousSha) || !VALID_SHA40_PATTERN.test(currentSha)) {
        throw new Error('Commit range requires two 40-character hexadecimal SHAs');
    }
    return {
        shortRange: `${previousSha.slice(0, 10)}..${currentSha.slice(0, 10)}`,
        compareUrl: `https://github.com/jcosta33/sourdaw/compare/${previousSha}...${currentSha}`,
    };
}

function formatFailureListLines(entries: readonly UnitFailureEntry[], limit: number): string[] {
    const sanitized = normalizeUnitFailureEntries(entries);
    const lines = sanitized.slice(0, limit).map((entry) => `- \`${entry.file}\` — \`${entry.testCase}\``);
    const remaining = sanitized.length - Math.min(sanitized.length, limit);
    if (remaining > 0) {
        lines.push(`- ... and ${remaining} more`);
    }
    return lines;
}

function formatFailureSummaryLine(
    baseline: Extract<UnitFailureBaseline, { kind: 'available' }>,
    currentSummary: NightlyUnitFailureSummary,
    delta: UnitFailureDelta,
    range: { shortRange: string; compareUrl: string }
): string {
    const ref = `vs. run #${baseline.runId}, \`${range.shortRange}\` — ${range.compareUrl}`;
    if (currentSummary.complete) {
        return `Summary: ${delta.newFailures.length} new, ${delta.stillFailing.length} still failing, ${delta.repaired.length} repaired (${ref}).`;
    }
    return `Summary (incomplete unit run: ${currentSummary.completedShards.length}/${currentSummary.expectedShards} shards completed): ${delta.newFailures.length} new observed, ${delta.stillFailing.length} still failing; repaired count omitted (${ref}).`;
}

export function formatNightlyFailureComment(input: {
    failedJobs: readonly string[];
    runUrl: string;
    currentHeadSha: string;
    currentSummary: NightlyUnitFailureSummary | undefined;
    baseline: UnitFailureBaseline;
    maxListedCases?: number;
}): string {
    const failedJobs = input.failedJobs
        .map((job) => sanitizeInlineText(job, 100, ''))
        .filter((job) => job.length > 0);
    const lines = [
        'The nightly run against `main` failed.',
        '',
        `Failing jobs: ${failedJobs.join(', ')}`,
        '',
        sanitizeInlineText(input.runUrl, 512, ''),
        '',
        '### Unit test failures',
    ];
    if (input.currentSummary === undefined) {
        lines.push('Unit failure summary artifact was unavailable for this run; cannot compute unit test delta.');
        return `${lines.join('\n')}\n`;
    }
    if (input.baseline.kind === 'unavailable') {
        const reason = sanitizeInlineText(input.baseline.reason, 200, 'unavailable');
        lines.push(
            `Previous completed scheduled Nightly baseline is unavailable (${reason}); cannot classify unit failures as new or repaired.`
        );
        if (input.currentSummary.complete) {
            lines.push(`Failing unit test cases in this run: ${input.currentSummary.failures.length}.`);
        } else {
            lines.push(
                `Incomplete unit run (${input.currentSummary.completedShards.length}/${input.currentSummary.expectedShards} shards completed); observed failing unit test cases: ${input.currentSummary.failures.length}.`
            );
        }
        return `${lines.join('\n')}\n`;
    }
    const delta = classifyUnitFailureDelta(input.baseline.summary.failures, input.currentSummary.failures);
    const range = formatCommitRange(input.baseline.headSha, input.currentHeadSha);
    lines.push(formatFailureSummaryLine(input.baseline, input.currentSummary, delta, range));
    const maxListed = input.maxListedCases ?? 50;
    if (delta.newFailures.length === 0) {
        if (input.currentSummary.complete) {
            lines.push(`No new unit test failures in \`${range.shortRange}\`.`);
        } else {
            lines.push(`No new unit test failures observed in completed shards for \`${range.shortRange}\`.`);
        }
    } else {
        lines.push(`New unit failures (\`${range.shortRange}\`):`);
        lines.push(...formatFailureListLines(delta.newFailures, maxListed));
    }
    if (input.currentSummary.complete && delta.repaired.length > 0) {
        lines.push(
            `Repaired unit tests (${delta.repaired.length}):`,
            ...formatFailureListLines(delta.repaired, Math.min(maxListed, 20))
        );
    }
    return `${lines.join('\n')}\n`;
}
