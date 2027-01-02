import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import {
    findPreviousUnitFailureBaseline,
    type NightlyReportPort,
    type NightlyRunArtifact,
    type NightlyWorkflowRun,
} from '../nightlyFailureReport.ts';
import {
    classifyUnitFailureDelta,
    extractUnitFailuresFromVitestReport,
    formatCommitRange,
    formatNightlyFailureComment,
    MAX_UNIT_FAILURE_ARTIFACT_BYTES,
    mergeUnitFailureShards,
    NIGHTLY_UNIT_FAILURES_ARTIFACT,
    NIGHTLY_UNIT_FAILURES_FILE,
    parseNightlyUnitFailureSummary,
    parseWorkerUnitFailureReport,
    SUITE_FAILURE_CASE_NAME,
    UNIT_FAILURE_PARTIAL_ENV,
    UNIT_FAILURE_REPORT_FILE_ENV,
    UNIT_FAILURE_SHARD_DIRECTORY,
    UNIT_FAILURE_WORKER_JSON,
    writeUnitFailureReportFile,
    type NightlyUnitFailureSummary,
    type UnitFailureShardPacket,
} from '../nightlyUnitFailures.ts';
import { buildNightlyUnitFailureSummaryFromDir } from '../nightlyUnitFailureSummary.ts';
import { type UnitIsolationContext, type UnitIsolationPorts } from '../unitShardContext.ts';
import { exportUnitFailureShard } from '../unitShardExecution.ts';
import { readVitestJsonReport } from '../vitestZeroTestReport.ts';

const PREV_SHA = '1111111111111111111111111111111111111111';
const CURR_SHA = '2222222222222222222222222222222222222222';
const OLDER_SHA = '3333333333333333333333333333333333333333';

function createStoredZip(fileName: string, content: Buffer): Buffer {
    const nameBytes = Buffer.from(fileName, 'utf8');
    const fileCrc = crc32(content);
    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(content.length, 18);
    localHeader.writeUInt32LE(content.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(content.length, 20);
    centralHeader.writeUInt32LE(content.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    nameBytes.copy(centralHeader, 46);

    const endRecord = Buffer.alloc(22);
    endRecord.writeUInt32LE(0x06054b50, 0);
    endRecord.writeUInt16LE(1, 8);
    endRecord.writeUInt16LE(1, 10);
    endRecord.writeUInt32LE(centralHeader.length, 12);
    endRecord.writeUInt32LE(localHeader.length + content.length, 16);
    return Buffer.concat([localHeader, content, centralHeader, endRecord]);
}

function makeShardPacket(overrides: Partial<UnitFailureShardPacket> = {}): UnitFailureShardPacket {
    return {
        version: 1,
        revision: CURR_SHA,
        runId: '500',
        attempt: '1',
        shard: 1,
        shardCount: 8,
        completed: true,
        failures: [],
        ...overrides,
    };
}

function makeSummary(overrides: Partial<NightlyUnitFailureSummary> = {}): NightlyUnitFailureSummary {
    return {
        version: 1,
        runId: 500,
        attempt: 1,
        headSha: CURR_SHA,
        complete: true,
        expectedShards: 8,
        completedShards: [1, 2, 3, 4, 5, 6, 7, 8],
        failures: [],
        ...overrides,
    };
}

function makeArtifactZip(summary: NightlyUnitFailureSummary): { zip: Buffer; digest: string } {
    const zip = createStoredZip(NIGHTLY_UNIT_FAILURES_FILE, Buffer.from(JSON.stringify(summary), 'utf8'));
    return { zip, digest: `sha256:${createHash('sha256').update(zip).digest('hex')}` };
}

function makeRun(overrides: Partial<NightlyWorkflowRun> = {}): NightlyWorkflowRun {
    return {
        id: 499,
        runAttempt: 1,
        event: 'schedule',
        headBranch: 'main',
        headSha: PREV_SHA,
        status: 'completed',
        conclusion: 'failure',
        ...overrides,
    };
}

function makeArtifact(overrides: Partial<NightlyRunArtifact> = {}): NightlyRunArtifact {
    return {
        id: 9001,
        name: NIGHTLY_UNIT_FAILURES_ARTIFACT,
        expired: false,
        sizeInBytes: 512,
        digest: `sha256:${'0'.repeat(64)}`,
        workflowRunId: 499,
        workflowRunHeadSha: PREV_SHA,
        workflowRunHeadBranch: 'main',
        ...overrides,
    };
}

describe('extractUnitFailuresFromVitestReport', () => {
    it('extracts multiple cases per spec, prefers fullName, falls back to ancestorTitles+title, and omits raw error text', () => {
        const cwd = '/workspace/sourdaw';
        const rawJson = JSON.stringify({
            success: false,
            numTotalTests: 3,
            testResults: [
                {
                    name: '/workspace/sourdaw/src/a.spec.ts',
                    status: 'failed',
                    message: 'RAW_ERROR_SECRET_TOKEN_123',
                    assertionResults: [
                        {
                            status: 'failed',
                            fullName: 'suite \u001B[31mred\u001B[0m `backtick`\nnewline',
                            failureMessages: ['AssertionError: expected 1 to be 2'],
                        },
                        { status: 'failed', ancestorTitles: ['outer', 'inner'], title: 'second case' },
                        { status: 'passed', fullName: 'passing case' },
                    ],
                },
                {
                    name: './src/suiteCrash.spec.ts',
                    status: 'failed',
                    message: 'Cannot find module SECRET_STACK_TRACE',
                    assertionResults: [],
                },
                {
                    name: '/etc/passwd',
                    status: 'failed',
                    assertionResults: [{ status: 'failed', fullName: 'outside' }],
                },
                {
                    name: '../outside/escape.spec.ts',
                    status: 'failed',
                    assertionResults: [{ status: 'failed', fullName: 'escape' }],
                },
            ],
        });
        const failures = extractUnitFailuresFromVitestReport(readVitestJsonReport(rawJson), cwd);
        expect(failures).toEqual([
            { file: 'src/a.spec.ts', testCase: SUITE_FAILURE_CASE_NAME },
            { file: 'src/a.spec.ts', testCase: 'outer > inner > second case' },
            { file: 'src/a.spec.ts', testCase: "suite red 'backtick' newline" },
            { file: 'src/suiteCrash.spec.ts', testCase: SUITE_FAILURE_CASE_NAME },
        ]);
        expect(JSON.stringify(failures)).not.toContain('RAW_ERROR_SECRET_TOKEN_123');
        expect(JSON.stringify(failures)).not.toContain('SECRET_STACK_TRACE');
        expect(JSON.stringify(failures)).not.toContain('AssertionError');
    });

    it('writes worker report files honoring partial env and undefined reports', () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'sourdaw-worker-report-'));
        try {
            const reportFile = join(tempDir, 'nested', 'failures.json');
            const parsed = readVitestJsonReport(
                JSON.stringify({
                    success: false,
                    numTotalTests: 1,
                    testResults: [
                        {
                            name: '/workspace/sourdaw/src/x.spec.ts',
                            status: 'failed',
                            assertionResults: [{ status: 'failed', fullName: 'broken' }],
                        },
                    ],
                })
            );

            writeUnitFailureReportFile(
                { [UNIT_FAILURE_REPORT_FILE_ENV]: reportFile },
                '/workspace/sourdaw',
                parsed,
                true
            );
            expect(parseWorkerUnitFailureReport(readFileSync(reportFile, 'utf8'))).toEqual({
                version: 1,
                completed: true,
                failures: [{ file: 'src/x.spec.ts', testCase: 'broken' }],
            });

            writeUnitFailureReportFile(
                { [UNIT_FAILURE_REPORT_FILE_ENV]: reportFile, [UNIT_FAILURE_PARTIAL_ENV]: '1' },
                '/workspace/sourdaw',
                parsed,
                true
            );
            expect(parseWorkerUnitFailureReport(readFileSync(reportFile, 'utf8'))).toEqual({
                version: 1,
                completed: false,
                failures: [{ file: 'src/x.spec.ts', testCase: 'broken' }],
            });

            writeUnitFailureReportFile(
                { [UNIT_FAILURE_REPORT_FILE_ENV]: reportFile },
                '/workspace/sourdaw',
                undefined,
                true
            );
            expect(parseWorkerUnitFailureReport(readFileSync(reportFile, 'utf8'))).toEqual({
                version: 1,
                completed: false,
                failures: [],
            });
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });
});

describe('mergeUnitFailureShards and directory builder', () => {
    it('marks summary complete only when all 8 matching shards completed once', () => {
        const allPackets = Array.from({ length: 8 }, (_, index) =>
            makeShardPacket({
                shard: index + 1,
                failures: index === 2 ? [{ file: 'src/c.spec.ts', testCase: 'case c' }] : [],
            })
        );
        const mismatchedRevision = makeShardPacket({
            revision: PREV_SHA,
            shard: 2,
            failures: [{ file: 'src/old.spec.ts', testCase: 'y' }],
        });
        const complete = mergeUnitFailureShards({
            runId: 500,
            attempt: 1,
            headSha: CURR_SHA,
            expectedShards: 8,
            packets: [
                ...allPackets,
                makeShardPacket({ runId: '999', shard: 1, failures: [{ file: 'src/wrong.spec.ts', testCase: 'x' }] }),
                mismatchedRevision,
            ],
        });
        expect(complete.complete).toBe(true);
        expect(complete.completedShards).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        expect(complete.failures).toEqual([{ file: 'src/c.spec.ts', testCase: 'case c' }]);

        const missingShard = mergeUnitFailureShards({
            runId: 500,
            attempt: 1,
            headSha: CURR_SHA,
            expectedShards: 8,
            packets: allPackets.slice(0, 7),
        });
        expect(missingShard.complete).toBe(false);
        expect(missingShard.completedShards).toEqual([1, 2, 3, 4, 5, 6, 7]);

        const incompleteShard = mergeUnitFailureShards({
            runId: 500,
            attempt: 1,
            headSha: CURR_SHA,
            expectedShards: 8,
            packets: [...allPackets.slice(0, 7), makeShardPacket({ shard: 8, completed: false })],
        });
        expect(incompleteShard.complete).toBe(false);
        expect(incompleteShard.completedShards).toEqual([1, 2, 3, 4, 5, 6, 7]);

        const duplicateShard = mergeUnitFailureShards({
            runId: 500,
            attempt: 1,
            headSha: CURR_SHA,
            expectedShards: 8,
            packets: [...allPackets, makeShardPacket({ shard: 1 })],
        });
        expect(duplicateShard.complete).toBe(false);
        expect(duplicateShard.completedShards).toEqual([2, 3, 4, 5, 6, 7, 8]);
    });

    it('builds summary file on disk from shard json packets', () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'sourdaw-nightly-summary-'));
        try {
            const shardsDir = join(tempDir, 'shards');
            const summaryDir = join(tempDir, 'summary');
            mkdirSync(shardsDir, { recursive: true });
            for (let shard = 1; shard <= 8; shard += 1) {
                const packet = makeShardPacket({
                    shard,
                    failures: shard === 4 ? [{ file: 'src/d.spec.ts', testCase: 'fails' }] : [],
                });
                writeFileSync(join(shardsDir, `shard-${shard}.json`), JSON.stringify(packet));
            }
            const summary = buildNightlyUnitFailureSummaryFromDir({
                shardsDir,
                summaryDir,
                runId: 500,
                attempt: 1,
                headSha: CURR_SHA,
                expectedShards: 8,
            });
            expect(summary.complete).toBe(true);
            const written = parseNightlyUnitFailureSummary(
                readFileSync(join(summaryDir, NIGHTLY_UNIT_FAILURES_FILE), 'utf8')
            );
            expect(written).toEqual(summary);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });
});

describe('classifyUnitFailureDelta', () => {
    it('classifies a second failure in the same spec file as new while keeping the first as stillFailing', () => {
        const delta = classifyUnitFailureDelta(
            [
                { file: 'src/shared.spec.ts', testCase: 'first case' },
                { file: 'src/fixed.spec.ts', testCase: 'fixed case' },
            ],
            [
                { file: 'src/shared.spec.ts', testCase: 'first case' },
                { file: 'src/shared.spec.ts', testCase: 'second case' },
            ]
        );
        expect(delta).toEqual({
            newFailures: [{ file: 'src/shared.spec.ts', testCase: 'second case' }],
            stillFailing: [{ file: 'src/shared.spec.ts', testCase: 'first case' }],
            repaired: [{ file: 'src/fixed.spec.ts', testCase: 'fixed case' }],
        });
    });
});

describe('findPreviousUnitFailureBaseline', () => {
    it('skips cancelled/non-schedule/non-main/incomplete runs and validates artifact metadata and sha256 digest', async () => {
        const olderSummary = makeSummary({
            runId: 495,
            headSha: OLDER_SHA,
            complete: true,
            failures: [{ file: 'src/old.spec.ts', testCase: 'old fail' }],
        });
        const olderBundle = makeArtifactZip(olderSummary);
        const incompleteBundle = makeArtifactZip(makeSummary({ runId: 498, headSha: PREV_SHA, complete: false }));

        const listRunArtifacts = vi.fn<NightlyReportPort['listRunArtifacts']>((runId) => {
            if (runId === 498) {
                return Promise.resolve([
                    makeArtifact({
                        id: 801,
                        workflowRunId: 498,
                        workflowRunHeadSha: PREV_SHA,
                        sizeInBytes: incompleteBundle.zip.length,
                        digest: incompleteBundle.digest,
                    }),
                ]);
            }
            return Promise.resolve([
                makeArtifact({
                    id: 802,
                    workflowRunId: 495,
                    workflowRunHeadSha: OLDER_SHA,
                    sizeInBytes: olderBundle.zip.length,
                    digest: olderBundle.digest,
                }),
            ]);
        });
        const port: NightlyReportPort = {
            listScheduledRuns: () =>
                Promise.resolve([
                    makeRun({ id: 500, headSha: CURR_SHA }),
                    makeRun({ id: 499, conclusion: 'cancelled' }),
                    makeRun({ id: 498, headSha: PREV_SHA, conclusion: 'failure' }),
                    makeRun({ id: 497, event: 'workflow_dispatch' }),
                    makeRun({ id: 496, headBranch: 'feature' }),
                    makeRun({ id: 495, headSha: OLDER_SHA, conclusion: 'success' }),
                ]),
            listRunArtifacts,
            downloadArtifact: (artifactId) =>
                Promise.resolve(artifactId === 801 ? incompleteBundle.zip : olderBundle.zip),
        };

        expect(await findPreviousUnitFailureBaseline(500, port)).toEqual({
            kind: 'available',
            runId: 495,
            headSha: OLDER_SHA,
            summary: olderSummary,
        });
        expect(listRunArtifacts.mock.calls.map(([id]) => id)).toEqual([498, 495]);
    });

    it('returns unavailable when artifact is missing, expired, has invalid/mismatched digest, size, or attempt', async () => {
        const missingPort: NightlyReportPort = {
            listScheduledRuns: () => Promise.resolve([makeRun({ id: 499 })]),
            listRunArtifacts: () => Promise.resolve([]),
            downloadArtifact: () => Promise.reject(new Error('unexpected download')),
        };
        expect(await findPreviousUnitFailureBaseline(500, missingPort)).toEqual({
            kind: 'unavailable',
            reason: 'no unit failure artifact on run #499',
        });

        const expiredPort: NightlyReportPort = {
            listScheduledRuns: () => Promise.resolve([makeRun({ id: 499 })]),
            listRunArtifacts: () => Promise.resolve([makeArtifact({ expired: true })]),
            downloadArtifact: () => Promise.reject(new Error('unexpected download')),
        };
        expect(await findPreviousUnitFailureBaseline(500, expiredPort)).toEqual({
            kind: 'unavailable',
            reason: 'unit failure artifact expired on run #499',
        });

        const summaryAttempt1 = makeSummary({ runId: 499, attempt: 1, headSha: PREV_SHA, complete: true });
        const { zip, digest } = makeArtifactZip(summaryAttempt1);
        const makeRun499Port = (
            artifactOverrides: Partial<NightlyRunArtifact>,
            runOverrides: Partial<NightlyWorkflowRun> = {}
        ): NightlyReportPort => ({
            listScheduledRuns: () => Promise.resolve([makeRun({ id: 499, ...runOverrides })]),
            listRunArtifacts: () =>
                Promise.resolve([makeArtifact({ sizeInBytes: zip.length, digest, ...artifactOverrides })]),
            downloadArtifact: () => Promise.resolve(zip),
        });

        expect(await findPreviousUnitFailureBaseline(500, makeRun499Port({ digest: undefined }))).toEqual({
            kind: 'unavailable',
            reason: 'unit failure artifact digest invalid on run #499',
        });
        expect(await findPreviousUnitFailureBaseline(500, makeRun499Port({ digest: 'sha256:not-hex' }))).toEqual({
            kind: 'unavailable',
            reason: 'unit failure artifact digest invalid on run #499',
        });
        expect(
            await findPreviousUnitFailureBaseline(500, makeRun499Port({ digest: `sha256:${'f'.repeat(64)}` }))
        ).toEqual({
            kind: 'unavailable',
            reason: 'unit failure artifact digest mismatch on run #499',
        });
        expect(await findPreviousUnitFailureBaseline(500, makeRun499Port({ sizeInBytes: zip.length + 1 }))).toEqual({
            kind: 'unavailable',
            reason: 'unit failure artifact size mismatch on run #499',
        });
        expect(await findPreviousUnitFailureBaseline(500, makeRun499Port({}, { runAttempt: 2 }))).toEqual({
            kind: 'available',
            runId: 499,
            headSha: PREV_SHA,
            summary: summaryAttempt1,
        });

        const futureBundle = makeArtifactZip(
            makeSummary({ runId: 499, attempt: 2, headSha: PREV_SHA, complete: true })
        );
        const futureAttemptPort: NightlyReportPort = {
            listScheduledRuns: () => Promise.resolve([makeRun({ id: 499, runAttempt: 1 })]),
            listRunArtifacts: () =>
                Promise.resolve([makeArtifact({ sizeInBytes: futureBundle.zip.length, digest: futureBundle.digest })]),
            downloadArtifact: () => Promise.resolve(futureBundle.zip),
        };
        expect(await findPreviousUnitFailureBaseline(500, futureAttemptPort)).toEqual({
            kind: 'unavailable',
            reason: 'unit failure summary invalid on run #499',
        });
    });
});

describe('formatNightlyFailureComment', () => {
    it('renders new/still-failing/repaired counts, commit range, listed new cases, and sanitization', () => {
        const comment = formatNightlyFailureComment({
            failedJobs: ['unit', 'e2e'],
            runUrl: 'https://github.com/jcosta33/sourdaw/actions/runs/500',
            currentHeadSha: CURR_SHA,
            currentSummary: makeSummary({
                failures: [
                    { file: 'src/a.spec.ts', testCase: 'still failing' },
                    { file: 'src/b.spec.ts', testCase: 'new fail `inject`\nline' },
                ],
            }),
            baseline: {
                kind: 'available',
                runId: 499,
                headSha: PREV_SHA,
                summary: makeSummary({
                    runId: 499,
                    headSha: PREV_SHA,
                    failures: [
                        { file: 'src/a.spec.ts', testCase: 'still failing' },
                        { file: 'src/c.spec.ts', testCase: 'fixed case' },
                    ],
                }),
            },
        });

        expect(comment).toContain('Failing jobs: unit, e2e');
        expect(comment).toContain(
            `Summary: 1 new, 1 still failing, 1 repaired (vs. run #499, \`${PREV_SHA.slice(0, 10)}..${CURR_SHA.slice(0, 10)}\` — https://github.com/jcosta33/sourdaw/compare/${PREV_SHA}...${CURR_SHA}).`
        );
        expect(comment).toContain(
            "New unit failures (`1111111111..2222222222`):\n- `src/b.spec.ts` — `new fail 'inject' line`"
        );
        expect(comment).toContain('Repaired unit tests (1):\n- `src/c.spec.ts` — `fixed case`');
    });

    it('explicitly states when there are no new unit failures, when baseline is unavailable, and when current run is incomplete', () => {
        const noNewComment = formatNightlyFailureComment({
            failedJobs: ['unit'],
            runUrl: 'https://github.com/jcosta33/sourdaw/actions/runs/500',
            currentHeadSha: CURR_SHA,
            currentSummary: makeSummary({
                complete: false,
                completedShards: [1, 2, 3],
                failures: [{ file: 'src/a.spec.ts', testCase: 'existing failure' }],
            }),
            baseline: {
                kind: 'available',
                runId: 499,
                headSha: PREV_SHA,
                summary: makeSummary({
                    runId: 499,
                    headSha: PREV_SHA,
                    failures: [
                        { file: 'src/a.spec.ts', testCase: 'existing failure' },
                        { file: 'src/b.spec.ts', testCase: 'repaired or unrun' },
                    ],
                }),
            },
        });
        expect(noNewComment).toContain(
            'Summary (incomplete unit run: 3/8 shards completed): 0 new observed, 1 still failing; repaired count omitted'
        );
        expect(noNewComment).toContain(
            'No new unit test failures observed in completed shards for `1111111111..2222222222`.'
        );
        expect(noNewComment).not.toContain('Repaired unit tests');

        const unavailableComment = formatNightlyFailureComment({
            failedJobs: ['unit'],
            runUrl: 'https://github.com/jcosta33/sourdaw/actions/runs/500',
            currentHeadSha: CURR_SHA,
            currentSummary: makeSummary({ failures: [{ file: 'src/a.spec.ts', testCase: 'boom' }] }),
            baseline: { kind: 'unavailable', reason: 'unit failure artifact expired on run #499' },
        });
        expect(unavailableComment).toContain(
            'Previous completed scheduled Nightly baseline is unavailable (unit failure artifact expired on run #499); cannot classify unit failures as new or repaired.'
        );
        expect(unavailableComment).toContain('Failing unit test cases in this run: 1.');
        expect(unavailableComment).not.toContain('New unit failures');

        const missingCurrentComment = formatNightlyFailureComment({
            failedJobs: ['unit'],
            runUrl: 'https://github.com/jcosta33/sourdaw/actions/runs/500',
            currentHeadSha: CURR_SHA,
            currentSummary: undefined,
            baseline: { kind: 'unavailable', reason: 'no previous completed scheduled Nightly run found' },
        });
        expect(missingCurrentComment).toContain(
            'Unit failure summary artifact was unavailable for this run; cannot compute unit test delta.'
        );

        const truncatedComment = formatNightlyFailureComment({
            failedJobs: ['unit'],
            runUrl: 'https://github.com/jcosta33/sourdaw/actions/runs/500',
            currentHeadSha: CURR_SHA,
            currentSummary: makeSummary({
                failures: [
                    { file: 'src/1.spec.ts', testCase: 'c1' },
                    { file: 'src/2.spec.ts', testCase: 'c2' },
                    { file: 'src/3.spec.ts', testCase: 'c3' },
                ],
            }),
            baseline: {
                kind: 'available',
                runId: 499,
                headSha: PREV_SHA,
                summary: makeSummary({ runId: 499, headSha: PREV_SHA, failures: [] }),
            },
            maxListedCases: 2,
        });
        expect(truncatedComment).toContain('- `src/1.spec.ts` — `c1`');
        expect(truncatedComment).toContain('- `src/2.spec.ts` — `c2`');
        expect(truncatedComment).toContain('- ... and 1 more');
        expect(truncatedComment).not.toContain('src/3.spec.ts');

        expect(() => formatCommitRange('short', CURR_SHA)).toThrow(
            'Commit range requires two 40-character hexadecimal SHAs'
        );
        expect(() => formatCommitRange('g'.repeat(40), CURR_SHA)).toThrow(
            'Commit range requires two 40-character hexadecimal SHAs'
        );
    });
});

describe('exportUnitFailureShard', () => {
    const context: UnitIsolationContext = {
        workspace: '/var/tmp/ci-unit-01234567-0123-4123-8123-012345678901/checkout',
        sourceWorkspace: '/checkout',
        sourceHead: CURR_SHA,
        toolRoot: '/var/tmp/sourdaw-unit-tools-01234567-0123-4123-8123-012345678901',
        uid: 20000,
        gid: 20000,
        runnerUid: 1001,
        account: 'sdaw-unit-20000',
        home: '/var/tmp/ci-unit-01234567-0123-4123-8123-012345678901/home',
        store: '/var/tmp/ci-unit-01234567-0123-4123-8123-012345678901/store',
        temp: '/var/tmp/ci-unit-01234567-0123-4123-8123-012345678901/tmp',
        node: '/tools/node/bin/node',
        pnpm: '/var/tmp/sourdaw-unit-tools-01234567-0123-4123-8123-012345678901/pnpm',
    };

    function createExportPorts(stdout: string, status = 0) {
        const run = vi.fn<UnitIsolationPorts['run']>(() => ({ status, stdout, stderr: '' }));
        const write = vi.fn<UnitIsolationPorts['write']>();
        const ports: UnitIsolationPorts = {
            env: { RUNNER_TEMP: '/runner-temp', GITHUB_RUN_ID: '500', GITHUB_RUN_ATTEMPT: '1' },
            cwd: '/checkout',
            platform: 'linux',
            uid: 1001,
            pid: 777,
            node: context.node,
            run,
            canonical: (path) => path,
            metadata: () => ({ directory: true, file: false, uid: 1001, gid: 1001, mode: 0o700, device: 1 }),
            mkdir: vi.fn(),
            write,
            read: () => '',
            executable: vi.fn(),
            chooseUid: () => 20000,
            nonce: () => '01234567-0123-4123-8123-012345678901',
            independentObjects: vi.fn(),
            pause: vi.fn(),
        };
        return { ports, run, write };
    }

    it('reads worker failures under dropped identity and checks outcome consistency', () => {
        const workerJson = JSON.stringify({
            version: 1,
            completed: true,
            failures: [{ file: 'src/a.spec.ts', testCase: 'broken case' }],
        });
        const { ports, run, write } = createExportPorts(workerJson, 0);
        exportUnitFailureShard(ports, context, '3/8', 'failure');

        expect(run).toHaveBeenCalledWith(
            '/usr/bin/sudo',
            expect.arrayContaining([
                '/usr/bin/setpriv',
                '--reuid=20000',
                '--regid=20000',
                '--no-new-privs',
                '/usr/bin/head',
                '--bytes',
                String(MAX_UNIT_FAILURE_ARTIFACT_BYTES + 1),
                '--',
                join(context.temp, UNIT_FAILURE_SHARD_DIRECTORY, UNIT_FAILURE_WORKER_JSON),
            ]),
            { cwd: '/', maxBuffer: MAX_UNIT_FAILURE_ARTIFACT_BYTES + 1 }
        );
        expect(ports.mkdir).toHaveBeenCalledWith('/runner-temp/unit-failure-shard', 0o700);
        expect(write).toHaveBeenCalledWith(
            '/runner-temp/unit-failure-shard/shard-3.json',
            JSON.stringify({
                version: 1,
                revision: CURR_SHA,
                runId: '500',
                attempt: '1',
                shard: 3,
                shardCount: 8,
                completed: true,
                failures: [{ file: 'src/a.spec.ts', testCase: 'broken case' }],
            }),
            0o600
        );
    });

    it('marks missing/corrupt worker report or outcome mismatch as incomplete and rejects invalid identity', () => {
        const corrupt = createExportPorts('not-json', 1);
        exportUnitFailureShard(corrupt.ports, context, '2/8', 'failure');
        expect(JSON.parse(corrupt.write.mock.calls[0]?.[1] ?? '{}')).toMatchObject({
            shard: 2,
            completed: false,
            failures: [],
        });

        const mismatched = createExportPorts(JSON.stringify({ version: 1, completed: true, failures: [] }), 0);
        exportUnitFailureShard(mismatched.ports, context, '2/8', 'failure');
        expect(JSON.parse(mismatched.write.mock.calls[0]?.[1] ?? '{}')).toMatchObject({
            shard: 2,
            completed: false,
            failures: [],
        });

        const successWithFailures = createExportPorts(
            JSON.stringify({ version: 1, completed: true, failures: [{ file: 'src/a.spec.ts', testCase: 'fail' }] }),
            0
        );
        exportUnitFailureShard(successWithFailures.ports, context, '2/8', 'success');
        expect(JSON.parse(successWithFailures.write.mock.calls[0]?.[1] ?? '{}')).toMatchObject({
            shard: 2,
            completed: false,
            failures: [{ file: 'src/a.spec.ts', testCase: 'fail' }],
        });

        const invalidEnv = createExportPorts('{}', 0);
        invalidEnv.ports.env.GITHUB_RUN_ID = 'bad';
        expect(() => exportUnitFailureShard(invalidEnv.ports, context, '2/8', 'success')).toThrow(
            'unit failure export identity is invalid'
        );
    });
});
