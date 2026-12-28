import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { guardFailureReceiptPath, writeGuardFailureReceipt, type GuardFailureReceipt } from '../guardFailureReceipt';
import { readGuardFailureReceipt } from '../prContract';
import { main as runGuardCli, type DetectedLane, type GuardedCommandResult } from '../resourceGuard';

const MIB = 1024 ** 2;
const RECORDED_FILTER = 'export graph renders a soloed source';
const CORRECTED_FILTER = 'export graph renders a soloed track';
const TEST_TARGET = 'scripts/__tests__/graph.spec.ts';
const STALE_HEAD = '0000000000000000000000000000000000000000';
const DESCENDANT_HEAD = '2222222222222222222222222222222222222222';

const tempRoots: string[] = [];

afterEach(() => {
    while (tempRoots.length > 0) {
        const root = tempRoots.pop();
        if (root !== undefined) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

type LaneFixture = {
    primaryRoot: string;
    worktreePath: string;
    laneName: string;
    branch: string;
    headSha: string;
    lane: DetectedLane;
};

function createLaneFixture(files: Record<string, string> = {}): LaneFixture {
    const rawRoot = mkdtempSync(join(tmpdir(), 'sourdaw-test-filter-recovery-'));
    tempRoots.push(rawRoot);
    const root = realpathSync(rawRoot);
    const primaryRoot = join(root, 'primary');
    const worktreePath = join(root, 'lane');
    mkdirSync(primaryRoot, { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, 'package.json'), JSON.stringify({ name: 'fixture' }));
    writeFileSync(join(worktreePath, '.oxlint-quality.json'), JSON.stringify({}));
    writeFileSync(join(worktreePath, '.oxlint-plugins.json'), JSON.stringify({}));
    writeFileSync(join(worktreePath, '.oxlintrc.json'), JSON.stringify({}));
    mkdirSync(join(worktreePath, 'scripts'), { recursive: true });
    writeFileSync(join(worktreePath, 'scripts', 'runLint.ts'), '');
    mkdirSync(join(worktreePath, 'src'), { recursive: true });
    writeFileSync(join(worktreePath, 'src', 'a.ts'), 'export const a = 1;\n');

    for (const [relPath, contents] of Object.entries(files)) {
        const fullPath = join(worktreePath, relPath);
        mkdirSync(join(fullPath, '..'), { recursive: true });
        writeFileSync(fullPath, contents);
    }

    const laneName = 'fix-8923-fixture';
    const branch = 'fix/8923/fixture';
    const headSha = '1111111111111111111111111111111111111111';
    const lane: DetectedLane = {
        primaryRoot,
        worktreePath,
        laneName,
        branch,
        headSha,
    };

    return { primaryRoot, worktreePath, laneName, branch, headSha, lane };
}

function makeReceipt(
    fixture: LaneFixture,
    overrides: Partial<GuardFailureReceipt> & Pick<GuardFailureReceipt, 'command' | 'args'>
): GuardFailureReceipt {
    const receipt: GuardFailureReceipt = {
        version: 1,
        lane: fixture.laneName,
        branch: fixture.branch,
        headSha: STALE_HEAD,
        failedAt: '2026-12-25T00:00:00.000Z',
        reason: 'timeout',
        profile: 'focused',
        peakRssBytes: 1024 ** 3,
        maxRssBytes: 4096 * MIB,
        durationMs: 1200,
        cwd: fixture.worktreePath,
        ...overrides,
    };
    return receipt;
}

function makeReceiptWithoutCwd(
    fixture: LaneFixture,
    overrides: Partial<GuardFailureReceipt> & Pick<GuardFailureReceipt, 'command' | 'args'>
): GuardFailureReceipt {
    const receipt = makeReceipt(fixture, overrides);
    const withoutCwd: GuardFailureReceipt = { ...receipt };
    delete withoutCwd.cwd;
    return withoutCwd;
}

function cleanResult(maxRssBytes = 4096 * MIB): GuardedCommandResult {
    return {
        code: 0,
        signal: null,
        peakRssBytes: 1024 ** 3,
        maxRssBytes,
        durationMs: 500,
        output: '',
        omittedBytes: 0,
    };
}

function ensureReceiptDirectory(fixture: LaneFixture): void {
    mkdirSync(join(fixture.primaryRoot, '.agents', 'guard-failures'), { recursive: true });
}

function receiptBytes(fixture: LaneFixture): string {
    return readFileSync(guardFailureReceiptPath(fixture.primaryRoot, fixture.laneName), 'utf8');
}

function writeReceipt(fixture: LaneFixture, receipt: GuardFailureReceipt): string {
    writeGuardFailureReceipt(fixture.primaryRoot, receipt);
    return receiptBytes(fixture);
}

function writeRawReceipt(fixture: LaneFixture, raw: string): string {
    ensureReceiptDirectory(fixture);
    const path = guardFailureReceiptPath(fixture.primaryRoot, fixture.laneName);
    writeFileSync(path, raw, 'utf8');
    return readFileSync(path, 'utf8');
}

type CommandInputSlice = {
    command: string;
    args: string[];
    cwd?: string;
    profile: string;
    maxRssBytes?: number;
    timeoutMs?: number;
    diskReserveBytes?: number;
    showOutput?: boolean;
};

type CommandCall = CommandInputSlice;

type TestRunCommand = (input: CommandInputSlice) => Promise<GuardedCommandResult>;

function captureCall(input: CommandInputSlice): CommandCall {
    return {
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        profile: input.profile,
        maxRssBytes: input.maxRssBytes,
        timeoutMs: input.timeoutMs,
        diskReserveBytes: input.diskReserveBytes,
        showOutput: input.showOutput,
    };
}

function isVitestListCall(command: string, args: string[]): boolean {
    return command === 'pnpm' && args[0] === 'exec' && args[1] === 'vitest' && args[2] === 'list';
}

function oracleJsonPath(args: string[]): string {
    const option = args.find((argument) => argument.startsWith('--json='));
    if (option === undefined) {
        throw new Error('selection proof command is missing --json=<path>');
    }
    return option.slice('--json='.length);
}

const cleanRunCommand: TestRunCommand = async (input) => cleanResult(input.maxRssBytes);

async function executeRoute(
    fixture: LaneFixture,
    argv: string[],
    runCommand: TestRunCommand,
    detectLane: (cwd: string) => DetectedLane | undefined = () => fixture.lane
): Promise<{ code: number; calls: CommandCall[]; logs: string[]; errors: string[] }> {
    const calls: CommandCall[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const code = await runGuardCli(argv, {
        cwd: fixture.worktreePath,
        detectLane,
        assertModulesPreflight: () => undefined,
        log: (message) => logs.push(message),
        error: (message) => errors.push(message),
        runCommand: async (input) => {
            calls.push(captureCall(input));
            return runCommand(input);
        },
    });
    return { code, calls, logs, errors };
}

async function expectPositiveRecovery(
    fixture: LaneFixture,
    recordedArgs: string[],
    expectedCorrectedArgs: string[],
    recordedFilter = RECORDED_FILTER,
    correctedFilter = CORRECTED_FILTER
): Promise<void> {
    const receipt = makeReceipt(fixture, { command: 'pnpm', args: recordedArgs });
    writeReceipt(fixture, receipt);

    const { code, calls, errors } = await executeRoute(
        fixture,
        ['--recover', '--replace-test-filter', correctedFilter],
        async (input) => {
            if (isVitestListCall(input.command, input.args)) {
                writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
            }
            return cleanResult(input.maxRssBytes);
        }
    );

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args.slice(0, 7)).toEqual([
        'exec',
        'vitest',
        'list',
        TEST_TARGET,
        '-t',
        recordedFilter,
        '--no-staticParse',
    ]);
    expect(calls[1]?.args).toEqual(expectedCorrectedArgs);
    expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
}

async function expectReceiptPreservedOnCorrectedFailure(
    failure: Pick<GuardedCommandResult, 'code' | 'signal' | 'reason' | 'output'>
): Promise<void> {
    const fixture = createLaneFixture();
    const receipt = makeReceipt(fixture, {
        command: 'pnpm',
        args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
    });
    const originalBytes = writeReceipt(fixture, receipt);

    const { code, calls, errors } = await executeRoute(
        fixture,
        ['--recover', '--replace-test-filter', CORRECTED_FILTER],
        async (input) => {
            if (isVitestListCall(input.command, input.args)) {
                writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
                return cleanResult(input.maxRssBytes);
            }
            return { ...cleanResult(input.maxRssBytes), ...failure };
        }
    );

    expect(code).toBe(1);
    expect(calls).toHaveLength(2);
    expect(errors[0]).toContain('corrected test-filter recovery failed');
    expect(receiptBytes(fixture)).toBe(originalBytes);
    expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toEqual(receipt);
}

async function expectStaleIdentityRefusal(
    fixture: LaneFixture,
    mutate: (lane: DetectedLane) => DetectedLane
): Promise<void> {
    const receipt = makeReceipt(fixture, {
        command: 'pnpm',
        args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
    });
    const originalBytes = writeReceipt(fixture, receipt);
    let detections = 0;

    const { code, calls, errors } = await executeRoute(
        fixture,
        ['--recover', '--replace-test-filter', CORRECTED_FILTER],
        async (input) => {
            if (isVitestListCall(input.command, input.args)) {
                writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
            }
            return cleanResult(input.maxRssBytes);
        },
        () => {
            const detection = detections;
            detections += 1;
            return detection === 0 ? fixture.lane : mutate(fixture.lane);
        }
    );

    expect(code).toBe(1);
    expect(calls).toHaveLength(1);
    expect(errors[0]).toContain('not at the current lane head');
    expect(receiptBytes(fixture)).toBe(originalBytes);
}

async function expectStaleIdentityAfterCorrectedRun(
    fixture: LaneFixture,
    mutate: (lane: DetectedLane) => DetectedLane | undefined
): Promise<void> {
    const receipt = makeReceipt(fixture, {
        command: 'pnpm',
        args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
    });
    const originalBytes = writeReceipt(fixture, receipt);
    let detections = 0;

    const { code, calls, errors } = await executeRoute(
        fixture,
        ['--recover', '--replace-test-filter', CORRECTED_FILTER],
        async (input) => {
            if (isVitestListCall(input.command, input.args)) {
                writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
            }
            return cleanResult(input.maxRssBytes);
        },
        () => {
            const detection = detections;
            detections += 1;
            return detection < 2 ? fixture.lane : mutate(fixture.lane);
        }
    );

    expect(code).toBe(1);
    expect(calls).toHaveLength(2);
    expect(errors[0]).toContain('corrected test-filter evidence is not at the current lane head');
    expect(receiptBytes(fixture)).toBe(originalBytes);
}

async function expectNewerReceiptPreserved(replaceAt: 'selection proof' | 'corrected run'): Promise<void> {
    const fixture = createLaneFixture();
    const receipt = makeReceipt(fixture, {
        command: 'pnpm',
        args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
    });
    writeReceipt(fixture, receipt);
    const newerReceipt = makeReceipt(fixture, {
        command: 'pnpm',
        args: ['test:run', TEST_TARGET, '-t', 'a newer recorded filter'],
        headSha: fixture.headSha,
        reason: 'memory',
    });

    const { code, calls, errors } = await executeRoute(
        fixture,
        ['--recover', '--replace-test-filter', CORRECTED_FILTER],
        async (input) => {
            const oracle = isVitestListCall(input.command, input.args);
            if (oracle) {
                writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
            }
            if ((replaceAt === 'selection proof' && oracle) || (replaceAt === 'corrected run' && !oracle)) {
                writeGuardFailureReceipt(fixture.primaryRoot, newerReceipt);
            }
            return cleanResult(input.maxRssBytes);
        }
    );

    expect(code).toBe(1);
    expect(calls).toHaveLength(2);
    expect(errors[0]).toContain('preserving the current receipt');
    expect(receiptBytes(fixture)).toBe(`${JSON.stringify(newerReceipt, null, 2)}\n`);
    expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toEqual(newerReceipt);
}

async function expectFlagRefusal(argv: string[], expectedError: string): Promise<void> {
    const fixture = createLaneFixture();
    const receipt = makeReceipt(fixture, {
        command: 'pnpm',
        args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
    });
    const originalBytes = writeReceipt(fixture, receipt);

    const { code, calls, errors } = await executeRoute(fixture, argv, cleanRunCommand);

    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(errors[0]).toContain(expectedError);
    expect(receiptBytes(fixture)).toBe(originalBytes);
}

describe('resourceGuard audited test-filter recovery', () => {
    it('clears a stale receipt after the guarded collection proof selects zero executable tests and the corrected filter passes', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        writeReceipt(fixture, receipt);

        const { code, calls, logs, errors } = await executeRoute(
            fixture,
            [
                '--recover',
                '--replace-test-filter',
                CORRECTED_FILTER,
                '--timeout-ms',
                '30000',
                '--disk-reserve-mib',
                '1024',
            ],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(0);
        expect(errors).toEqual([]);
        expect(calls).toHaveLength(2);
        const [proofCall, correctedCall] = calls;
        expect(proofCall?.command).toBe('pnpm');
        expect(proofCall?.args.slice(0, 7)).toEqual([
            'exec',
            'vitest',
            'list',
            TEST_TARGET,
            '-t',
            RECORDED_FILTER,
            '--no-staticParse',
        ]);
        expect(proofCall?.args).toHaveLength(8);
        const proofJsonOption = proofCall?.args[7];
        expect(proofJsonOption).toMatch(/^--json=\//);
        const proofJsonPath = (proofJsonOption ?? '').slice('--json='.length);
        expect(proofCall?.cwd).toBe(fixture.worktreePath);
        expect(proofCall?.profile).toBe('focused');
        expect(proofCall?.maxRssBytes).toBe(receipt.maxRssBytes);
        expect(proofCall?.timeoutMs).toBe(30_000);
        expect(proofCall?.diskReserveBytes).toBe(1024 * MIB);
        expect(proofCall?.showOutput).toBe(false);
        expect(correctedCall?.command).toBe('pnpm');
        expect(correctedCall?.args).toEqual(['test:run', TEST_TARGET, '-t', CORRECTED_FILTER]);
        expect(correctedCall?.cwd).toBe(fixture.worktreePath);
        expect(correctedCall?.profile).toBe('focused');
        expect(correctedCall?.maxRssBytes).toBe(receipt.maxRssBytes);
        expect(correctedCall?.timeoutMs).toBe(30_000);
        expect(correctedCall?.diskReserveBytes).toBe(1024 * MIB);
        expect(logs).toContain(`guard: recovery test-name filter '${RECORDED_FILTER}' -> '${CORRECTED_FILTER}'`);
        expect(
            logs.some(
                (line) =>
                    line.includes('checking whether recorded test-name filter') &&
                    line.includes('exec vitest list') &&
                    line.includes(RECORDED_FILTER)
            )
        ).toBe(true);
        expect(logs.some((line) => line.includes(`selected 0 executable tests at head ${fixture.headSha}`))).toBe(true);
        expect(
            logs.some(
                (line) =>
                    line.includes(`verified current lane head ${fixture.headSha}`) &&
                    line.includes('clearing guard-failure receipt')
            )
        ).toBe(true);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
        expect(existsSync(proofJsonPath)).toBe(false);
        expect(existsSync(dirname(proofJsonPath))).toBe(false);
    });

    it('clears a stale receipt for a recorded separate --testNamePattern filter', async () => {
        const fixture = createLaneFixture();
        await expectPositiveRecovery(
            fixture,
            ['test:run', TEST_TARGET, '--testNamePattern', RECORDED_FILTER],
            ['test:run', TEST_TARGET, '--testNamePattern', CORRECTED_FILTER]
        );
    });

    it('clears a stale receipt for a recorded inline --testNamePattern= filter', async () => {
        const fixture = createLaneFixture();
        await expectPositiveRecovery(
            fixture,
            ['test:run', TEST_TARGET, `--testNamePattern=${RECORDED_FILTER}`],
            ['test:run', TEST_TARGET, `--testNamePattern=${CORRECTED_FILTER}`]
        );
    });

    it('keeps equals signs inside recorded and corrected -t patterns', async () => {
        const fixture = createLaneFixture();
        const recordedFilter = 'export graph = soloed source';
        const correctedFilter = 'export graph = soloed source > exact = title';
        await expectPositiveRecovery(
            fixture,
            ['test:run', TEST_TARGET, '-t', recordedFilter],
            ['test:run', TEST_TARGET, '-t', correctedFilter],
            recordedFilter,
            correctedFilter
        );
    });

    it('keeps equals signs inside recorded and corrected inline --testNamePattern= filters', async () => {
        const fixture = createLaneFixture();
        const recordedFilter = 'export graph = soloed source';
        const correctedFilter = 'export graph = soloed source > exact = title';
        await expectPositiveRecovery(
            fixture,
            ['test:run', TEST_TARGET, `--testNamePattern=${recordedFilter}`],
            ['test:run', TEST_TARGET, `--testNamePattern=${correctedFilter}`],
            recordedFilter,
            correctedFilter
        );
    });

    it('runs the selection proof from the lane root while the corrected run keeps the recorded cwd', async () => {
        const fixture = createLaneFixture();
        const receiptCwd = join(fixture.worktreePath, 'scripts');
        const receipt = makeReceipt(fixture, {
            cwd: receiptCwd,
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(0);
        expect(errors).toEqual([]);
        expect(calls).toHaveLength(2);
        expect(calls[0]?.cwd).toBe(fixture.worktreePath);
        expect(calls[1]?.cwd).toBe(receiptCwd);
        expect(calls[1]?.args).toEqual(['test:run', TEST_TARGET, '-t', CORRECTED_FILTER]);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('refuses an active recorded filter from a subdirectory receipt cwd without running the corrected command', async () => {
        const fixture = createLaneFixture();
        const receiptCwd = join(fixture.worktreePath, 'scripts');
        const receipt = makeReceipt(fixture, {
            cwd: receiptCwd,
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);
        const listed = [{ name: 'export graph renders a soloed source', file: TEST_TARGET }];

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), JSON.stringify(listed), 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.cwd).toBe(fixture.worktreePath);
        expect(errors[0]).toContain(`recorded test-name filter '${RECORDED_FILTER}' still selects 1 executable test`);
        expect(errors[0]).toContain('refusing corrected test filter');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('runs the proof and corrected command under the receipt profile when no override is given', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            profile: 'broad',
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(0);
        expect(errors).toEqual([]);
        expect(calls).toHaveLength(2);
        expect(calls[0]?.profile).toBe('broad');
        expect(calls[1]?.profile).toBe('broad');
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('applies explicit profile and max-rss overrides to both the proof and corrected calls', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            profile: 'broad',
            maxRssBytes: 8192 * MIB,
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER, '--profile', 'focused', '--max-rss-mib', '512'],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), '[]', 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(0);
        expect(errors).toEqual([]);
        expect(calls).toHaveLength(2);
        expect(calls[0]?.profile).toBe('focused');
        expect(calls[1]?.profile).toBe('focused');
        expect(calls[0]?.maxRssBytes).toBe(512 * MIB);
        expect(calls[1]?.maxRssBytes).toBe(512 * MIB);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('leaves the receipt unresolved when ordinary --recover replay hits the zero-test guard exit', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(fixture, ['--recover'], async (input) => ({
            ...cleanResult(input.maxRssBytes),
            code: 1,
            output: 'Vitest zero-test guard: zero executed assertions; failing the run',
        }));

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(receipt.args);
        expect(errors).toContain(`guard: recovery failed; lane ${fixture.laneName} remains stopped`);
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('does not discharge a stale receipt when a normal guarded run uses corrected args at a descendant head', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
            headSha: fixture.headSha,
        });
        const originalBytes = writeReceipt(fixture, receipt);
        const descendantLane: DetectedLane = { ...fixture.lane, headSha: DESCENDANT_HEAD };

        const { code, calls } = await executeRoute(
            fixture,
            ['--', 'pnpm', 'test:run', TEST_TARGET, '-t', CORRECTED_FILTER],
            cleanRunCommand,
            () => descendantLane
        );

        expect(code).toBe(0);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(['test:run', TEST_TARGET, '-t', CORRECTED_FILTER]);
        expect(receiptBytes(fixture)).toBe(originalBytes);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toEqual(receipt);
    });

    it('refuses a corrected filter when the recorded filter still selects executable tests', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);
        const listed = [
            { name: 'export graph renders a soloed source', file: TEST_TARGET },
            { name: 'export graph renders a soloed source variant', file: TEST_TARGET },
        ];

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), JSON.stringify(listed), 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(errors[0]).toContain(`recorded test-name filter '${RECORDED_FILTER}' still selects 2 executable tests`);
        expect(errors[0]).toContain('refusing corrected test filter');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses when the selection proof exits non-zero', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => ({
                ...cleanResult(input.maxRssBytes),
                code: 1,
                output: 'collection failed',
            })
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(errors[0]).toContain('selection proof failed');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('preserves the original receipt when the selection proof stops with a guard timeout', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => ({
                ...cleanResult(input.maxRssBytes),
                code: 1,
                signal: 'SIGKILL',
                reason: 'timeout',
                output: '',
            })
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(errors[0]).toContain('selection proof failed');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it.each<[string, 'timeout' | 'leak' | 'memory']>([
        ['timeout', 'timeout'],
        ['leak', 'leak'],
        ['memory', 'memory'],
    ])('preserves the original receipt when the selection proof reports %s with exit 0', async (_label, reason) => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => ({
                ...cleanResult(input.maxRssBytes),
                code: 0,
                signal: null,
                reason,
                output: '',
            })
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(errors[0]).toContain('selection proof failed');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses when the selection proof does not write its JSON result', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(errors[0]).toContain('did not produce a provable test list');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it.each<[string, string]>([
        ['malformed JSON', '{'],
        ['non-array JSON', JSON.stringify({ tests: [] })],
        ['an entry with a non-string name', JSON.stringify([{ name: 1, file: TEST_TARGET }])],
        ['an entry missing its file', JSON.stringify([{ name: 'collected test' }])],
    ])('refuses when the selection proof writes %s', async (_label, rawJson) => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            async (input) => {
                if (isVitestListCall(input.command, input.args)) {
                    writeFileSync(oracleJsonPath(input.args), rawJson, 'utf8');
                }
                return cleanResult(input.maxRssBytes);
            }
        );

        expect(code).toBe(1);
        expect(calls).toHaveLength(1);
        expect(errors[0]).toContain('did not produce a provable test list');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('preserves the receipt byte-for-byte when the corrected run exits 1', async () => {
        await expectReceiptPreservedOnCorrectedFailure({
            code: 1,
            signal: null,
            reason: undefined,
            output: 'tests failed',
        });
    });

    it('preserves the receipt byte-for-byte when the corrected run hits the zero-test guard exit', async () => {
        await expectReceiptPreservedOnCorrectedFailure({
            code: 1,
            signal: null,
            reason: undefined,
            output: 'Vitest zero-test guard: zero executed assertions; failing the run',
        });
    });

    it('preserves the original receipt when the corrected run stops with a guard timeout', async () => {
        await expectReceiptPreservedOnCorrectedFailure({
            code: 1,
            signal: 'SIGKILL',
            reason: 'timeout',
            output: '',
        });
    });

    it('preserves the original receipt when the corrected run stops with a guard memory kill', async () => {
        await expectReceiptPreservedOnCorrectedFailure({
            code: null,
            signal: null,
            reason: 'memory',
            output: '',
        });
    });

    it('preserves the original receipt when the corrected run reports a timeout with exit 0', async () => {
        await expectReceiptPreservedOnCorrectedFailure({
            code: 0,
            signal: null,
            reason: 'timeout',
            output: '',
        });
    });

    it('preserves the original receipt when the corrected run reports a leak with exit 0', async () => {
        await expectReceiptPreservedOnCorrectedFailure({
            code: 0,
            signal: null,
            reason: 'leak',
            output: '',
        });
    });

    it('refuses corrected evidence when the lane head changes during the selection proof', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityRefusal(fixture, (lane) => ({ ...lane, headSha: DESCENDANT_HEAD }));
    });

    it('refuses corrected evidence when the primary root changes during the selection proof', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityRefusal(fixture, (lane) => ({
            ...lane,
            primaryRoot: join(fixture.primaryRoot, 'moved'),
        }));
    });

    it('refuses corrected evidence when the lane name changes during the selection proof', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityRefusal(fixture, (lane) => ({ ...lane, laneName: 'fix-8923-other' }));
    });

    it('refuses corrected evidence when the branch changes during the selection proof', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityRefusal(fixture, (lane) => ({ ...lane, branch: 'fix/8923/other' }));
    });

    it('refuses corrected evidence when the worktree path changes during the selection proof', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityRefusal(fixture, (lane) => ({
            ...lane,
            worktreePath: join(fixture.worktreePath, 'moved'),
        }));
    });

    it('refuses corrected evidence when the lane head changes during the corrected run', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityAfterCorrectedRun(fixture, (lane) => ({
            ...lane,
            headSha: DESCENDANT_HEAD,
        }));
    });

    it('refuses corrected evidence when the primary root changes during the corrected run', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityAfterCorrectedRun(fixture, (lane) => ({
            ...lane,
            primaryRoot: join(fixture.primaryRoot, 'moved'),
        }));
    });

    it('refuses corrected evidence when the lane name changes during the corrected run', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityAfterCorrectedRun(fixture, (lane) => ({
            ...lane,
            laneName: 'fix-8923-other',
        }));
    });

    it('refuses corrected evidence when the branch changes during the corrected run', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityAfterCorrectedRun(fixture, (lane) => ({
            ...lane,
            branch: 'fix/8923/other',
        }));
    });

    it('refuses corrected evidence when the worktree path changes during the corrected run', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityAfterCorrectedRun(fixture, (lane) => ({
            ...lane,
            worktreePath: join(fixture.worktreePath, 'moved'),
        }));
    });

    it('refuses corrected evidence when the lane is no longer detected after the corrected run', async () => {
        const fixture = createLaneFixture();
        await expectStaleIdentityAfterCorrectedRun(fixture, () => undefined);
    });

    it('refuses a receipt whose recorded lane differs from the detected lane before spawning', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            lane: 'some-other-lane',
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeRawReceipt(fixture, `${JSON.stringify(receipt, null, 2)}\n`);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain("records lane 'some-other-lane' but the detected lane is 'fix-8923-fixture'");
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses a receipt whose recorded branch differs from the detected branch before spawning', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            branch: 'fix/9999/other',
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain("records branch 'fix/9999/other' but the detected branch is 'fix/8923/fixture'");
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses a receipt whose recorded cwd is outside the lane before spawning', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            cwd: fixture.primaryRoot,
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain('guard-failure receipt cwd is outside the author lane');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses a legacy receipt without cwd when --original-cwd is absent', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceiptWithoutCwd(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain('legacy guard-failure receipt requires --original-cwd');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('preserves a newer receipt installed during the selection proof', async () => {
        await expectNewerReceiptPreserved('selection proof');
    });

    it('preserves a newer receipt installed during the corrected run', async () => {
        await expectNewerReceiptPreserved('corrected run');
    });

    it('refuses before spawning when two orphaned receipt claims exist', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
        });
        ensureReceiptDirectory(fixture);
        const claimA = join(fixture.primaryRoot, '.agents', 'guard-failures', `${fixture.laneName}.json.claim-a`);
        const claimB = join(fixture.primaryRoot, '.agents', 'guard-failures', `${fixture.laneName}.json.claim-b`);
        const claimBytes = `${JSON.stringify(receipt, null, 2)}\n`;
        writeFileSync(claimA, claimBytes, 'utf8');
        writeFileSync(claimB, claimBytes, 'utf8');

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain('multiple orphaned guard-failure receipt claims');
        expect(readFileSync(claimA, 'utf8')).toBe(claimBytes);
        expect(readFileSync(claimB, 'utf8')).toBe(claimBytes);
        expect(existsSync(guardFailureReceiptPath(fixture.primaryRoot, fixture.laneName))).toBe(false);
    });

    it('refuses --replace-test-filter when no guard-failure receipt is active', async () => {
        const fixture = createLaneFixture();

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain('--replace-test-filter requires an active guard-failure receipt');
        expect(existsSync(guardFailureReceiptPath(fixture.primaryRoot, fixture.laneName))).toBe(false);
    });

    it('refuses malformed receipt JSON without changing its bytes', async () => {
        const fixture = createLaneFixture();
        const originalBytes = writeRawReceipt(fixture, '{');

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain('is not valid JSON');
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it.each<[string, string[], string]>([
        ['no positional test target', ['test:run', '-t', RECORDED_FILTER], 'no positional test target'],
        ['zero test-name filters', ['test:run', TEST_TARGET], 'has no test-name filter'],
        [
            'multiple test-name filters',
            ['test:run', TEST_TARGET, '-t', RECORDED_FILTER, '--testNamePattern', 'another filter'],
            'multiple test-name filters',
        ],
        ['a missing filter value', ['test:run', TEST_TARGET, '-t'], 'missing test-name filter value'],
        ['an empty recorded filter', ['test:run', TEST_TARGET, '-t', ''], 'test-name filter must not be empty'],
        [
            'a flag-like recorded filter',
            ['test:run', TEST_TARGET, '-t', '-flag'],
            "test-name filter must not start with '-'",
        ],
        [
            'an empty inline --testNamePattern= filter',
            ['test:run', TEST_TARGET, '--testNamePattern='],
            'test-name filter must not be empty',
        ],
        [
            'a recorded positional target with a control character',
            ['test:run', `${TEST_TARGET}\n`, '-t', RECORDED_FILTER],
            'positional test target must not contain control characters',
        ],
        [
            'the unsupported -t= form',
            ['test:run', TEST_TARGET, `-t=${RECORDED_FILTER}`],
            'unsupported test-name filter form',
        ],
        [
            'an extra recorded flag',
            ['test:run', TEST_TARGET, '-t', RECORDED_FILTER, '--reporter=dot'],
            'unsupported argument',
        ],
        [
            'a recorded -- separator',
            ['test:run', TEST_TARGET, '-t', RECORDED_FILTER, '--', 'another-target'],
            "contains '--'",
        ],
        [
            'a recorded filter with a control character',
            ['test:run', TEST_TARGET, '-t', `${RECORDED_FILTER}\n`],
            'control characters',
        ],
        ['an empty positional target', ['test:run', ''], 'empty positional test target'],
    ])('refuses a recorded receipt with %s', async (_label, recordedArgs, expectedError) => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, { command: 'pnpm', args: recordedArgs });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain(expectedError);
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses a receipt recorded for a non-pnpm command', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'node',
            args: ['scripts/runTests.js'],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain("requires a recorded 'pnpm test:run' guard-failure receipt");
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('refuses a pnpm receipt whose recorded command is not test:run', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['lint', TEST_TARGET],
        });
        const originalBytes = writeReceipt(fixture, receipt);

        const { code, calls, errors } = await executeRoute(
            fixture,
            ['--recover', '--replace-test-filter', CORRECTED_FILTER],
            cleanRunCommand
        );

        expect(code).toBe(1);
        expect(calls).toEqual([]);
        expect(errors[0]).toContain("requires a recorded 'pnpm test:run' guard-failure receipt");
        expect(receiptBytes(fixture)).toBe(originalBytes);
    });

    it('rejects --replace-test-filter without --recover', async () => {
        await expectFlagRefusal(
            ['--replace-test-filter', CORRECTED_FILTER, '--', 'pnpm', 'test:run', TEST_TARGET],
            '--replace-test-filter requires --recover'
        );
    });

    it('rejects --replace-test-filter without a corrected value', async () => {
        await expectFlagRefusal(
            ['--recover', '--replace-test-filter'],
            '--replace-test-filter requires a corrected test-name filter'
        );
    });

    it('rejects a repeated --replace-test-filter', async () => {
        await expectFlagRefusal(
            [
                '--recover',
                '--replace-test-filter',
                CORRECTED_FILTER,
                '--replace-test-filter',
                'another corrected filter',
            ],
            '--replace-test-filter may be specified only once'
        );
    });

    it('rejects an empty corrected test filter', async () => {
        await expectFlagRefusal(['--recover', '--replace-test-filter', ''], 'must not be empty');
    });

    it('rejects a corrected test filter equal to the recorded filter', async () => {
        await expectFlagRefusal(
            ['--recover', '--replace-test-filter', RECORDED_FILTER],
            'must differ from the recorded filter'
        );
    });

    it('rejects a corrected test filter that starts with a hyphen', async () => {
        await expectFlagRefusal(['--recover', '--replace-test-filter', '-soloed'], "must not start with '-'");
    });

    it('rejects a corrected test filter containing a control character', async () => {
        await expectFlagRefusal(
            ['--recover', '--replace-test-filter', `${CORRECTED_FILTER}\n`],
            'must not contain control characters'
        );
    });

    it('rejects --replace-test-filter combined with --replace-lint-target', async () => {
        await expectFlagRefusal(
            [
                '--recover',
                '--replace-test-filter',
                CORRECTED_FILTER,
                '--replace-lint-target',
                `${TEST_TARGET}=${TEST_TARGET}`,
            ],
            '--replace-test-filter cannot be combined with --replace-lint-target'
        );
    });

    it('rejects --replace-test-filter combined with an explicit recovery proof', async () => {
        await expectFlagRefusal(
            ['--recover', '--replace-test-filter', CORRECTED_FILTER, '--', 'pnpm', 'lint'],
            '--replace-test-filter cannot be combined with an explicit recovery proof'
        );
    });

    it('does not accept a --clear-receipt option', async () => {
        await expectFlagRefusal(['--recover', '--clear-receipt'], 'unknown option: --clear-receipt');
    });

    it('still clears an exactly replayed receipt at a descendant head', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['test:run', TEST_TARGET, '-t', RECORDED_FILTER],
            headSha: fixture.headSha,
        });
        writeReceipt(fixture, receipt);
        const descendantLane: DetectedLane = { ...fixture.lane, headSha: DESCENDANT_HEAD };

        const { code, calls, logs } = await executeRoute(
            fixture,
            ['--', 'pnpm', 'test:run', TEST_TARGET, '-t', RECORDED_FILTER],
            cleanRunCommand,
            () => descendantLane
        );

        expect(code).toBe(0);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(['test:run', TEST_TARGET, '-t', RECORDED_FILTER]);
        expect(
            logs.some((line) => line.includes('guard: failure resolved by committed change 222222222; receipt cleared'))
        ).toBe(true);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('still discharges a baseline-aware lint receipt through pnpm lint at a descendant head', async () => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            headSha: fixture.headSha,
        });
        writeReceipt(fixture, receipt);
        const descendantLane: DetectedLane = { ...fixture.lane, headSha: DESCENDANT_HEAD };

        const { code, calls } = await executeRoute(
            fixture,
            ['--', 'pnpm', 'lint', 'src/a.ts'],
            cleanRunCommand,
            () => descendantLane
        );

        expect(code).toBe(0);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual(['lint', 'src/a.ts']);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });
});
