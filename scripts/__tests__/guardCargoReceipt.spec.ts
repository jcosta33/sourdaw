import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    cargoTestInvocationDigest,
    guardFailureReceiptPath,
    parseGuardFailureReceipt,
    writeInitialGuardFailureReceipt,
    type GuardFailureReceipt,
} from '../guardFailureReceipt';

const receipt: GuardFailureReceipt = {
    version: 1,
    lane: 'test',
    branch: 'fix/test',
    headSha: 'a'.repeat(40),
    failedAt: '2026-01-01',
    reason: 'memory',
    command: 'pnpm',
    args: ['test:run', '--', '--test', 'example', 'module::case'],
    cwd: '/tmp/lane',
    profile: 'focused',
    peakRssBytes: 1,
    maxRssBytes: 1,
    durationMs: 1,
    original: {
        reason: 'memory',
        phase: 'running',
        run: { token: 'a', supervisor: { pid: 1, startedAt: 'now' }, directoryIdentity: '1:1' },
        process: 'exited',
        storage: 'removed',
    },
};

describe('Cargo failure receipt binding', () => {
    it('binds the original invocation and refuses incomplete disposal', () => {
        const digest = cargoTestInvocationDigest(receipt);
        expect(digest).toMatch(/^[a-f0-9]{64}$/);
        expect(
            cargoTestInvocationDigest({ ...receipt, args: [...receipt.args.slice(0, 4), 'module::other'] })
        ).not.toBe(digest);
        expect(
            cargoTestInvocationDigest({ ...receipt, original: { ...receipt.original!, storage: 'unknown' } })
        ).toBeUndefined();
        expect(cargoTestInvocationDigest({ ...receipt, command: 'cargo' })).toBeUndefined();
    });
    it('validates digest syntax and preserves an incumbent receipt', () => {
        const root = mkdtempSync(join(tmpdir(), 'guard-cargo-receipt-'));
        try {
            expect(() =>
                parseGuardFailureReceipt(JSON.stringify({ ...receipt, originalInvocationDigest: 'bad' }))
            ).toThrow();
            const path = guardFailureReceiptPath(root, receipt.lane);
            expect(writeInitialGuardFailureReceipt(root, receipt)).toBe(true);
            const original = readFileSync(path);
            expect(writeInitialGuardFailureReceipt(root, { ...receipt, branch: 'other' })).toBe(false);
            expect(readFileSync(path)).toEqual(original);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('Cargo proof environment', () => {
    it('refuses compiler and runner overrides before launching Cargo', async () => {
        const { proveCargoIntegrationTest } = await import('../guardRecoveryProof');
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-cargo-env-')));
        try {
            for (const key of ['CARGO_BUILD_RUSTC', 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER']) {
                const previous = process.env[key];
                process.env[key] = 'untrusted';
                try {
                    expect(() =>
                        proveCargoIntegrationTest({
                            laneRoot: root,
                            manifestPath: root,
                            packageName: 'fixture',
                            target: 'fixture',
                            sourcePath: root,
                            caseName: 'case',
                            tempRoot: root,
                        })
                    ).toThrow('compiler or target environment overrides');
                } finally {
                    if (previous === undefined) {
                        delete process.env[key];
                    } else {
                        process.env[key] = previous;
                    }
                }
            }
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('Cargo recovery admission', () => {
    it('requires the digest option to be standalone recovery', async () => {
        const { parseCliArgs, main } = await import('../resourceGuard');
        const digest = 'a'.repeat(64);
        expect(parseCliArgs(['--recover', '--recover-cargo-test', digest]).recoverCargoTest).toBe(digest);
        expect(() => parseCliArgs(['--recover-cargo-test', digest])).toThrow();
        expect(() => parseCliArgs(['--recover', '--recover-cargo-test', digest, '--', 'node'])).toThrow();
        expect(() => parseCliArgs(['--recover', '--recover-cargo-test', digest, '--original-cwd', '.'])).toThrow();
        const errors: string[] = [];
        expect(
            await main(['--recover', '--recover-cargo-test', digest], {
                detectLane: () => undefined,
                error: (message) => errors.push(message),
            })
        ).toBe(1);
        expect(errors.join(' ')).toContain('requires an author lane');
    });
    it('does not spawn and releases storage when an admitted pre-spawn check fails', async () => {
        const { runGuardedCommand } = await import('../resourceGuard');
        const root = mkdtempSync(join(tmpdir(), 'guard-cargo-admission-'));
        const marker = join(root, 'spawned');
        let offered: unknown;
        let disposed: unknown;
        try {
            await expect(
                runGuardedCommand({
                    command: process.execPath,
                    args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
                    profile: 'focused',
                    cwd: root,
                    admissionRoot: root,
                    storageRoot: join(root, 'storage'),
                    availableMemoryBytes: 128 * 1024 ** 3,
                    beforeSpawn: (run) => {
                        offered = run;
                        throw new Error('changed receipt');
                    },
                    onPreSpawnDisposed: (run) => {
                        disposed = run;
                    },
                })
            ).rejects.toThrow('changed receipt');
            expect(offered).toBeDefined();
            expect(disposed).toEqual(offered);
            expect(() => readFileSync(marker)).toThrow();
            expect(readdirSync(join(root, 'storage'))).toEqual(['.claims']);
            expect(readdirSync(join(root, 'storage', '.claims'))).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('Cargo proof reservation ownership', () => {
    it('rejects a missing reservation with real matching Guard storage and parent', async () => {
        const { runGuardedCommand } = await import('../resourceGuard');
        const root = mkdtempSync(join(tmpdir(), 'guard-cargo-reservation-'));
        try {
            const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts/resourceGuard.ts')).href;
            const script = `const m = await import(${JSON.stringify(moduleUrl)}); m.assertCargoProofGuardOwnership(); const temp = process.env.TMPDIR; process.env.TMPDIR = temp + '/missing/tmp'; try { m.assertCargoProofGuardOwnership(); process.exitCode = 3; } catch (error) { if (error.message !== 'Cargo proof requires Guard-owned temporary storage and reservation') throw error; console.log('temp-refused'); } process.env.TMPDIR = temp; process.env.SOURDAW_RESOURCE_SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; try { m.assertCargoProofGuardOwnership(); process.exitCode = 2; } catch (error) { if (error.message !== 'Cargo proof requires a live Guard reservation') throw error; console.log('reservation-refused'); }`;
            const result = await runGuardedCommand({
                command: process.execPath,
                args: ['--input-type=module', '-e', script],
                profile: 'focused',
                cwd: root,
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                availableMemoryBytes: 128 * 1024 ** 3,
                requireOwnedSession: true,
            });
            expect({ code: result.code, output: result.output }).toEqual({
                code: 0,
                output: 'temp-refused\nreservation-refused',
            });
            expect(result.cleanupEvidence?.storage).toBe('removed');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('Cargo proof mismatched live reservation', () => {
    it('refuses a present reservation owned by a different supervisor', async () => {
        const { runGuardedCommand } = await import('../resourceGuard');
        const root = mkdtempSync(join(tmpdir(), 'guard-cargo-wrong-owner-'));
        try {
            const moduleUrl = pathToFileURL(join(process.cwd(), 'scripts/resourceGuard.ts')).href;
            const script = `
                import { readFileSync, writeFileSync, rmSync } from 'node:fs';
                import { join } from 'node:path';
                const m = await import(${JSON.stringify(moduleUrl)});
                m.assertCargoProofGuardOwnership();
                const session = process.env.SOURDAW_RESOURCE_SESSION;
                const dir = join(process.env.SOURDAW_RESOURCE_ROOT, 'sourdaw-validation.reservations');
                const genuinePath = join(dir, session + '.json');
                const original = readFileSync(genuinePath);
                const fakeToken = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
                const fakePath = join(dir, fakeToken + '.json');
                const fake = JSON.parse(original.toString('utf8'));
                fake.token = fakeToken;
                fake.pid = process.ppid + 1;
                writeFileSync(fakePath, JSON.stringify(fake), { flag: 'wx' });
                try {
                    process.env.SOURDAW_RESOURCE_SESSION = fakeToken;
                    try { m.assertCargoProofGuardOwnership(); process.exitCode = 2; }
                    catch (error) {
                        if (error.message !== 'Cargo proof reservation does not match its live Guard owner: supervisor pid') throw error;
                        console.log('wrong-owner-refused');
                    }
                } finally {
                    process.env.SOURDAW_RESOURCE_SESSION = session;
                    rmSync(fakePath);
                }
                if (!readFileSync(genuinePath).equals(original)) throw new Error('genuine reservation changed');
                m.assertCargoProofGuardOwnership();
            `;
            const result = await runGuardedCommand({
                command: process.execPath,
                args: ['--input-type=module', '-e', script],
                profile: 'focused',
                cwd: root,
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                availableMemoryBytes: 128 * 1024 ** 3,
                requireOwnedSession: true,
            });
            expect({ code: result.code, output: result.output }).toEqual({ code: 0, output: 'wrong-owner-refused' });
            expect(result.cleanupEvidence?.storage).toBe('removed');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('Guard asynchronous no-PID disposal', () => {
    it('reports the matching disposed identity when spawn fails', async () => {
        const { runGuardedCommand } = await import('../resourceGuard');
        const root = mkdtempSync(join(tmpdir(), 'guard-cargo-no-pid-'));
        let offered: unknown;
        let disposed: unknown;
        try {
            await expect(
                runGuardedCommand({
                    command: join(root, 'missing-executable'),
                    args: [],
                    profile: 'focused',
                    cwd: root,
                    admissionRoot: root,
                    storageRoot: join(root, 'storage'),
                    availableMemoryBytes: 128 * 1024 ** 3,
                    beforeSpawn: (run) => {
                        offered = run;
                    },
                    onPreSpawnDisposed: (run) => {
                        disposed = run;
                    },
                })
            ).rejects.toThrow();
            expect(offered).toBeDefined();
            expect(disposed).toEqual(offered);
            expect(readdirSync(join(root, 'storage'))).toEqual(['.claims']);
            expect(readdirSync(join(root, 'storage', '.claims'))).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('integrated Cargo recovery', () => {
    it.each([
        {
            scenario: 'exact success',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: true,
            admissionRefusal: false,
        },
        {
            scenario: 'mismatched invocation binding',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: true,
        },
        {
            scenario: 'zero exact match despite prefix decoy',
            target: 'example',
            caseName: 'select',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'failing exact case',
            target: 'example',
            caseName: 'selected_decoy',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'absent target',
            target: 'absent',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: true,
        },
        {
            scenario: 'custom harness',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: true,
        },
        {
            scenario: 'ambiguous target across packages',
            target: 'example',
            caseName: 'selected',
            duplicate: true,
            success: false,
            admissionRefusal: true,
        },
        {
            scenario: 'stale head after spawn',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'identical replacement before postcheck',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'identical replacement at claim',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'identical replacement after claim',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'missing cleanup evidence',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'orphaned attempt',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: true,
        },
        {
            scenario: 'mismatched cleanup identity',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
        {
            scenario: 'held storage',
            target: 'example',
            caseName: 'selected',
            duplicate: false,
            success: false,
            admissionRefusal: false,
        },
    ])(
        '$scenario',
        async ({ scenario, target, caseName, duplicate, success, admissionRefusal }) => {
            const { main, runGuardedCommand } = await import('../resourceGuard');
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-cargo-integration-')));
            const laneRoot = join(root, 'lane');
            const primaryRoot = join(root, 'primary');
            mkdirSync(join(laneRoot, 'crates', 'first', 'tests'), { recursive: true });
            mkdirSync(join(laneRoot, 'crates', 'second', 'src'), { recursive: true });
            mkdirSync(primaryRoot);
            const run = (command: string, args: string[]) => {
                const result = spawnSync(command, args, {
                    cwd: laneRoot,
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        GIT_CONFIG_SYSTEM: '/dev/null',
                        GIT_AUTHOR_NAME: 'Fixture',
                        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
                        GIT_COMMITTER_NAME: 'Fixture',
                        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
                    },
                });
                if (result.status !== 0) {
                    throw new Error(`${command} failed: ${result.stderr}`);
                }
                return result.stdout.trim();
            };
            try {
                writeFileSync(
                    join(laneRoot, 'Cargo.toml'),
                    '[workspace]\nmembers = ["crates/first", "crates/second"]\nresolver = "2"\n'
                );
                writeFileSync(
                    join(laneRoot, 'package.json'),
                    JSON.stringify({ scripts: { 'cargo:test': 'cargo test' } })
                );
                writeFileSync(
                    join(laneRoot, 'crates/first/Cargo.toml'),
                    '[package]\nname = "first"\nversion = "0.1.0"\nedition = "2021"\n' +
                        (scenario === 'custom harness'
                            ? '[[test]]\nname = "example"\npath = "tests/example.rs"\nharness = false\n'
                            : '')
                );
                writeFileSync(
                    join(laneRoot, 'crates/first/tests/example.rs'),
                    '#[test]\nfn selected() { assert_eq!(2 + 2, 4); }\n#[test]\nfn selected_decoy() { panic!("must be filtered"); }\n'
                );
                writeFileSync(
                    join(laneRoot, 'crates/second/Cargo.toml'),
                    '[package]\nname = "second"\nversion = "0.1.0"\nedition = "2021"\n'
                );
                writeFileSync(join(laneRoot, 'crates/second/src/lib.rs'), 'pub fn value() -> u8 { 1 }\n');
                if (duplicate) {
                    mkdirSync(join(laneRoot, 'crates/second/tests'));
                    writeFileSync(join(laneRoot, 'crates/second/tests/example.rs'), '#[test] fn selected() {}\n');
                }
                run('cargo', ['generate-lockfile', '--offline']);
                run('git', ['init', '-b', 'fix/test']);
                run('git', ['add', '.']);
                run('git', ['commit', '-m', 'fixture']);
                const headSha = run('git', ['rev-parse', 'HEAD']);
                const lane = { primaryRoot, laneName: 'fixture', branch: 'fix/test', headSha, worktreePath: laneRoot };
                const candidate: GuardFailureReceipt = {
                    ...receipt,
                    lane: lane.laneName,
                    branch: lane.branch,
                    headSha,
                    cwd: laneRoot,
                    args: ['test:run', '--', '--test', target, caseName],
                    original: {
                        ...receipt.original!,
                        run: {
                            token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                            supervisor: { pid: 1, startedAt: 'now' },
                            directoryIdentity: '1:1',
                        },
                    },
                };
                candidate.originalInvocationDigest = cargoTestInvocationDigest(candidate);
                expect(candidate.originalInvocationDigest).toBeDefined();
                if (scenario === 'mismatched invocation binding') {
                    const wrongBinding = cargoTestInvocationDigest({
                        ...candidate,
                        args: ['test:run', '--', '--test', target, 'other'],
                    });
                    expect(wrongBinding).toBeDefined();
                    expect(wrongBinding).not.toBe(candidate.originalInvocationDigest);
                    candidate.originalInvocationDigest = wrongBinding;
                }
                expect(writeInitialGuardFailureReceipt(primaryRoot, candidate)).toBe(true);
                const receiptPath = guardFailureReceiptPath(primaryRoot, lane.laneName);
                const before = readFileSync(receiptPath);
                const originalStat = statSync(receiptPath);
                const originalIdentity = { dev: originalStat.dev, ino: originalStat.ino };
                const digest = createHash('sha256').update(before).digest('hex');
                if (scenario === 'orphaned attempt') {
                    writeFileSync(`${receiptPath}.cargo-proof-${digest}.release-orphan`, 'retained');
                }
                const errors: string[] = [];
                const logs: string[] = [];
                let currentLane = lane;
                let observedOutput = '';
                const mockMode = [
                    'stale head after spawn',
                    'identical replacement before postcheck',
                    'identical replacement after claim',
                    'identical replacement at claim',
                    'missing cleanup evidence',
                    'held storage',
                    'mismatched cleanup identity',
                ].includes(scenario);
                const fakeRun = async (input: Parameters<typeof import('../resourceGuard').runGuardedCommand>[0]) => {
                    const proofRun = {
                        token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                        supervisor: { pid: 2, startedAt: 'now' },
                        directoryIdentity: '2:2',
                    };
                    input.beforeSpawn?.(proofRun);
                    if (scenario === 'stale head after spawn') {
                        currentLane = { ...lane, headSha: 'b'.repeat(40) };
                    }
                    if (scenario === 'identical replacement before postcheck') {
                        renameSync(receiptPath, `${receiptPath}.old`);
                        writeFileSync(receiptPath, before);
                    }
                    return {
                        code: 0,
                        signal: null,
                        output: '',
                        omittedBytes: 0,
                        peakRssBytes: 0,
                        maxRssBytes: 1,
                        durationMs: 1,
                        ...(scenario === 'missing cleanup evidence'
                            ? {}
                            : {
                                  cleanupEvidence: {
                                      phase: 'running' as const,
                                      run: {
                                          ...proofRun,
                                          token:
                                              scenario === 'mismatched cleanup identity'
                                                  ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
                                                  : proofRun.token,
                                      },
                                      process: 'exited' as const,
                                      storage: scenario === 'held storage' ? ('held' as const) : ('removed' as const),
                                  },
                              }),
                    };
                };
                let replacementIdentity: { dev: number; ino: number } | undefined;
                const replaceBeforeClaim: typeof renameSync = (oldPath, newPath) => {
                    renameSync(oldPath, `${receiptPath}.prior-claim`);
                    writeFileSync(receiptPath, before);
                    const replacement = statSync(receiptPath);
                    replacementIdentity = { dev: replacement.dev, ino: replacement.ino };
                    renameSync(oldPath, newPath);
                };
                const replaceAfterClaim: typeof renameSync = (oldPath, newPath) => {
                    renameSync(oldPath, newPath);
                    writeFileSync(receiptPath, before);
                };
                const replacesAtClaim = scenario === 'identical replacement at claim';
                const replacesAfterClaim = scenario === 'identical replacement after claim';
                const claimRename = replacesAtClaim ? replaceBeforeClaim : replaceAfterClaim;
                const code = await main(['--recover', '--recover-cargo-test', digest, '--max-rss-mib', '1536'], {
                    cwd: laneRoot,
                    detectLane: () => currentLane,
                    runCommand: mockMode
                        ? fakeRun
                        : async (input) => {
                              const result = await runGuardedCommand(input);
                              observedOutput = result.output;
                              return result;
                          },
                    ...(replacesAtClaim || replacesAfterClaim
                        ? { clearReceiptPorts: { renameSync: claimRename } }
                        : {}),
                    assertModulesPreflight: () => {},
                    ...(admissionRefusal
                        ? {
                              runCommand: async () => {
                                  throw new Error('unexpected spawn');
                              },
                          }
                        : {}),
                    error: (message) => errors.push(message),
                    log: (message) => logs.push(message),
                });
                if (success) {
                    expect({ code, errors }).toEqual({ code: 0, errors: [] });
                    expect(logs.join(' ')).toContain('package first, target example, case selected');
                    expect(existsSync(receiptPath)).toBe(false);
                    expect(
                        readdirSync(join(primaryRoot, '.agents/guard-failures')).filter((name) =>
                            name.includes('.cargo-proof-')
                        )
                    ).toEqual([]);
                } else {
                    expect(code).toBe(1);
                    expect(errors.join(' ')).not.toContain('unexpected spawn');
                    expect(readFileSync(receiptPath)).toEqual(before);
                    if (
                        ['held storage', 'missing cleanup evidence', 'mismatched cleanup identity'].includes(scenario)
                    ) {
                        if (scenario === 'held storage') {
                            renameSync(receiptPath, `${receiptPath}.prior-inode`);
                            writeFileSync(receiptPath, before);
                        }
                        let secondSpawned = false;
                        const secondErrors: string[] = [];
                        const second = await main(['--recover', '--recover-cargo-test', digest], {
                            cwd: laneRoot,
                            detectLane: () => lane,
                            assertModulesPreflight: () => {},
                            runCommand: async () => {
                                secondSpawned = true;
                                throw new Error('unexpected second spawn');
                            },
                            error: (message) => secondErrors.push(message),
                        });
                        expect(second).toBe(1);
                        expect(secondSpawned).toBe(false);
                        expect(secondErrors.join(' ')).toContain('existing attempt');
                        expect(readFileSync(receiptPath)).toEqual(before);
                    }
                    if (scenario === 'zero exact match despite prefix decoy') {
                        expect(observedOutput).toContain('Cargo test output did not prove the exact successful case');
                    }
                    if (scenario === 'failing exact case') {
                        expect(observedOutput).toContain('Cargo test executable failed or produced unexpected stderr');
                    }
                    if (scenario === 'mismatched invocation binding') {
                        expect(errors.join(' ')).toContain('receipt or lane identity does not match');
                    }
                    if (scenario === 'identical replacement at claim') {
                        expect(errors.join(' ')).toContain('receipt changed or could not be cleared');
                        expect(replacementIdentity).toBeDefined();
                        expect(replacementIdentity).not.toEqual(originalIdentity);
                        const preserved = statSync(receiptPath);
                        expect({ dev: preserved.dev, ino: preserved.ino }).toEqual(replacementIdentity);
                    }
                    if (scenario === 'orphaned attempt') {
                        expect(errors.join(' ')).toContain('existing attempt or orphan');
                    }
                    if (scenario === 'stale head after spawn') {
                        expect(errors.join(' ')).toContain('receipt or lane identity does not match');
                    }
                    if (scenario === 'identical replacement before postcheck') {
                        expect(errors.join(' ')).toContain('receipt was replaced');
                    }
                    if (scenario === 'identical replacement after claim') {
                        expect(errors.join(' ')).toContain('receipt changed or could not be cleared');
                    }
                    if (
                        scenario === 'missing cleanup evidence' ||
                        scenario === 'held storage' ||
                        scenario === 'mismatched cleanup identity'
                    ) {
                        expect(errors.join(' ')).toContain('proof or cleanup failed');
                    }
                }
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        },
        120_000
    );
});

describe('Cargo binding CLI lineage', () => {
    it.each(['ordinary', 'recovery'] as const)(
        'mints the first binding and removes it after a failed %s rewrite',
        async (route) => {
            const { main } = await import('../resourceGuard');
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-cargo-lineage-')));
            const laneRoot = join(root, 'lane');
            const primaryRoot = join(root, 'primary');
            mkdirSync(laneRoot);
            mkdirSync(primaryRoot);
            const lane = {
                primaryRoot,
                laneName: 'lineage',
                branch: 'fix/lineage',
                headSha: 'a'.repeat(40),
                worktreePath: laneRoot,
            };
            const evidence = {
                phase: 'running' as const,
                run: {
                    token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    supervisor: { pid: 11, startedAt: 'first' },
                    directoryIdentity: '1:11',
                },
                process: 'exited' as const,
                storage: 'removed' as const,
            };
            const failedResult = {
                code: 1,
                signal: null,
                reason: 'memory' as const,
                output: '',
                omittedBytes: 0,
                peakRssBytes: 1,
                maxRssBytes: 2,
                durationMs: 3,
                cleanupEvidence: evidence,
            };
            const argv = ['--', 'pnpm', 'test:run', '--', '--test', 'example', 'selected'];
            const path = guardFailureReceiptPath(primaryRoot, lane.laneName);
            try {
                const options = {
                    cwd: laneRoot,
                    detectLane: () => lane,
                    assertModulesPreflight: () => {},
                    runCommand: async () => failedResult,
                    log: () => {},
                    error: () => {},
                };
                expect(await main(argv, options)).toBe(1);
                const first = parseGuardFailureReceipt(readFileSync(path, 'utf8'));
                expect(first.originalInvocationDigest).toBe(cargoTestInvocationDigest(first));
                expect(first.originalInvocationDigest).toMatch(/^[a-f0-9]{64}$/);
                expect(first.original).toEqual({ reason: 'memory', ...evidence });
                const nextLane = route === 'ordinary' ? { ...lane, headSha: 'b'.repeat(40) } : lane;
                const rewriteArgs = route === 'ordinary' ? argv : ['--recover'];
                expect(await main(rewriteArgs, { ...options, detectLane: () => nextLane })).toBe(1);
                const bytes = readFileSync(path);
                const rewritten = parseGuardFailureReceipt(bytes.toString('utf8'));
                expect(rewritten.original).toEqual(first.original);
                expect(rewritten.originalInvocationDigest).toBeUndefined();
                let spawned = false;
                const errors: string[] = [];
                const digest = createHash('sha256').update(bytes).digest('hex');
                expect(
                    await main(['--recover', '--recover-cargo-test', digest], {
                        ...options,
                        detectLane: () => nextLane,
                        runCommand: async () => {
                            spawned = true;
                            return failedResult;
                        },
                        error: (message) => errors.push(message),
                    })
                ).toBe(1);
                expect(spawned).toBe(false);
                expect(errors.join(' ')).toContain('receipt or lane identity does not match');
                expect(readFileSync(path)).toEqual(bytes);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    );
});
