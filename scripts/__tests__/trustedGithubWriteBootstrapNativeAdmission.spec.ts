import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { trustedDependencyGraphs } from '../trusted-github/command-closures.ts';
import { trustedSnapshotRunsDetached } from '../trusted-github/snapshot-runner.ts';
import { resolveTrustedExecutable, resolveTrustedLauncherBinding } from '../trustedGithubWriteBootstrap.ts';

import {
    invokeNativeRetirement,
    invokeNativeReviewMutation,
    invokeNativeSupersession,
    retirementPaths,
    withNativeReviewMutation,
    withNativeSupersession,
} from './helpers/trustedGithubWriteFixtures.ts';

describe.each(['review:repair', 'review:confirm'] as const)('native %s process-tool admission', (command) => {
    it('owns the real pinned default process fence before authentication', () => {
        withNativeReviewMutation(command, (root, _bin, env) => {
            const result = invokeNativeReviewMutation(
                root,
                {
                    ...env,
                    SOURDAW_TRUSTED_PS_PATH: '/forged/ps',
                    SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
                },
                command
            );
            expect(result.status).toBe(1);
            expect(result.stderr).toContain(
                'controlled authentication refusal after review mutation owner acquisition'
            );
            const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
            expect(admitted.role).toBe(command === 'review:repair' ? 'author' : 'reviewer');
            expect(admitted.owner).toMatchObject({
                version: 4,
                operation: 'delivery',
                number: 2244,
                pid: admitted.pid,
                ownerFence: { kind: 'pgid', pgid: admitted.pid, leaderStartedAt: expect.any(String) },
                mutation: { phase: 'prepared', epoch: 0 },
            });
            expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
            expect(admitted.powershellPath).toBeUndefined();
            const lock = spawnSync(
                resolveTrustedExecutable('git'),
                ['rev-parse', '--verify', '--quiet', 'refs/sourdaw/delivery/pr-2244'],
                { cwd: root, env, encoding: 'utf8' }
            );
            expect(lock.status).toBe(1);
        });
    }, 30_000);

    it('detects an omitted fence classification before authentication', () => {
        withNativeReviewMutation(
            command,
            (root, _bin, env) => {
                const result = invokeNativeReviewMutation(root, env, command);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('mutation lock requires the trusted ps executable');
                expect(existsSync(join(root, 'admitted.json'))).toBe(false);
            },
            true
        );
    }, 30_000);

    it('pins required process tools through the launcher on both platforms', () => {
        withNativeReviewMutation(command, (root, bin, env) => {
            expect(resolveTrustedLauncherBinding(root, env, command, 'darwin').psPath).toBe(
                resolveTrustedExecutable('ps')
            );
            expect(resolveTrustedLauncherBinding(root, { ...env, PATH: bin }, command, 'win32').powershellPath).toBe(
                join(bin, 'powershell.exe')
            );
            expect(trustedSnapshotRunsDetached(command, 'darwin')).toBe(true);
            expect(trustedSnapshotRunsDetached(command, 'win32')).toBe(false);
            const missing = join(root, 'missing-tools');
            mkdirSync(missing);
            for (const name of ['git', 'git.exe']) {
                symlinkSync(resolveTrustedExecutable('git'), join(missing, name));
            }
            for (const name of ['gh', 'gh.exe']) {
                symlinkSync(join(bin, name), join(missing, name));
            }
            expect(() =>
                resolveTrustedLauncherBinding(
                    root,
                    {
                        ...env,
                        PATH: missing,
                        SOURDAW_TRUSTED_PS_PATH: '/forged/ps',
                    },
                    command,
                    'darwin'
                )
            ).toThrow('cannot resolve trusted ps executable');
            expect(() =>
                resolveTrustedLauncherBinding(
                    root,
                    {
                        ...env,
                        PATH: missing,
                        SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
                    },
                    command,
                    'win32'
                )
            ).toThrow('cannot resolve trusted powershell executable');
        });
    }, 30_000);
});

describe('native retirement process-tool admission', () => {
    it('owns the real pinned default process fence before the first retirement PR read', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeRetirement(root, { ...env, SOURDAW_TRUSTED_PS_PATH: '/forged/ps' });
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('controlled retirement refusal before remote mutation');
                const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
                expect(admitted.ownerFence).toMatchObject({
                    kind: 'pgid',
                    pgid: admitted.pid,
                    leaderStartedAt: expect.any(String),
                });
                expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
                expect(admitted.mutation).toEqual({ phase: 'prepared', epoch: 0 });
            },
            undefined,
            false,
            'admission'
        );
    }, 30_000);

    it('excludes a native contender while the creator can still roll its marker back', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeRetirement(root, env);
                expect(result.status).toBe(1);
                expect(result.stderr).toMatch(/review.*body/u);
                const contender = JSON.parse(readFileSync(join(root, 'contender.json'), 'utf8'));
                expect(contender.status).toBe(1);
                expect(contender.stderr).toContain('already being delivered');
                expect(JSON.parse(readFileSync(join(root, 'remote.json'), 'utf8'))).toEqual({
                    state: 'OPEN',
                    comments: [],
                });
                const lock = spawnSync(
                    resolveTrustedExecutable('git'),
                    ['rev-parse', '--verify', '--quiet', 'refs/sourdaw/delivery/pr-2244'],
                    { cwd: root, env, encoding: 'utf8' }
                );
                expect(lock.status).toBe(1);
            },
            undefined,
            false,
            'rollback'
        );
    }, 30_000);

    it.each(['direct-package', 'unfenced-command'] as const)(
        'detects %s before retirement PR I/O',
        { timeout: 30_000 },
        (mutation) => {
            withNativeSupersession(
                (root, _bin, env) => {
                    const result = invokeNativeRetirement(root, env);
                    expect(result.status).toBe(1);
                    expect(result.stderr).toContain('mutation lock requires the trusted ps executable');
                    expect(existsSync(join(root, 'admitted.json'))).toBe(false);
                },
                mutation,
                false,
                'admission'
            );
        }
    );

    it('pins the retirement process tools on both platforms and includes its complete source closure', () => {
        withNativeSupersession(
            (root, bin, env) => {
                expect(resolveTrustedLauncherBinding(root, env, 'pr:retire', 'darwin').psPath).toBe(
                    resolveTrustedExecutable('ps')
                );
                expect(
                    resolveTrustedLauncherBinding(root, { ...env, PATH: bin }, 'pr:retire', 'win32').powershellPath
                ).toBe(join(bin, 'powershell.exe'));
                expect(trustedSnapshotRunsDetached('pr:retire', 'darwin')).toBe(true);
                expect(trustedSnapshotRunsDetached('pr:retire', 'win32')).toBe(false);
                expect([...trustedDependencyGraphs['pr:retire']].sort()).toEqual([...retirementPaths].sort());
            },
            undefined,
            false,
            'admission'
        );
    }, 30_000);
});

describe('native supersession process-tool admission', () => {
    it('forwards the superseded parent flag through the native package into the owned parent proof read', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeSupersession(root, env, true);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('controlled parent proof read before remote mutation');
                const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
                expect(admitted.inspectedNumber).toBe(2245);
                expect(admitted.ownerNumber).toBe(2244);
                expect(admitted.mutation).toEqual({ phase: 'prepared', epoch: 0 });
                expect(admitted.ownerFence.kind).toBe('pgid');
                expect(admitted.ownerFence.pgid).toBe(admitted.pid);
                expect(admitted.ownerFence.leaderStartedAt).toEqual(expect.any(String));
                expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
            },
            undefined,
            true
        );
    }, 30_000);

    it('detects a dropped native parent argument before the parent proof read', () => {
        withNativeSupersession(
            (root, _bin, env) => {
                const result = invokeNativeSupersession(root, env, true);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('replacement PR #2246 does not target fix/fixture-parent');
                expect(result.stderr).not.toContain('controlled parent proof read before remote mutation');
                const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
                expect(admitted.inspectedNumber).toBe(2246);
                expect(admitted.ownerNumber).toBe(2244);
                expect(admitted.mutation).toEqual({ phase: 'prepared', epoch: 0 });
            },
            'dropped-parent-argument',
            true
        );
    }, 30_000);

    it('reaches the real default owner fence through the package and protected snapshot before PR I/O', () => {
        withNativeSupersession((root, _bin, env) => {
            const result = invokeNativeSupersession(root, {
                ...env,
                SOURDAW_TRUSTED_PS_PATH: '/forged/ps',
                SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
            });
            expect(result.status).toBe(1);
            expect(result.stderr).toContain('controlled refusal before remote mutation');
            const admitted = JSON.parse(readFileSync(join(root, 'admitted.json'), 'utf8'));
            expect(admitted.ownerFence.kind).toBe('pgid');
            expect(admitted.ownerFence.pgid).toBeGreaterThan(0);
            expect(admitted.ownerFence.pgid).toBe(admitted.pid);
            expect(admitted.ownerFence.leaderStartedAt).toEqual(expect.any(String));
            expect(admitted.psPath).toBe(resolveTrustedExecutable('ps'));
            expect(admitted.powershellPath).toBeUndefined();
        });
    }, 30_000);

    it.each(['direct-package', 'unfenced-command'] as const)(
        'detects %s before the first PR port call',
        { timeout: 30_000 },
        (mutation) => {
            withNativeSupersession((root, _bin, env) => {
                const result = invokeNativeSupersession(root, env);
                expect(result.status).toBe(1);
                expect(result.stderr).toContain('mutation lock requires the trusted ps executable');
                expect(existsSync(join(root, 'admitted.json'))).toBe(false);
            }, mutation);
        }
    );

    it('freezes POSIX ps and Windows PowerShell for the same supersession command', () => {
        withNativeSupersession((root, bin, env) => {
            const posix = resolveTrustedLauncherBinding(root, env, 'pr:supersede', 'darwin');
            expect(posix.psPath).toBe(resolveTrustedExecutable('ps'));
            expect(posix.powershellPath).toBeUndefined();
            const windows = resolveTrustedLauncherBinding(root, { ...env, PATH: bin }, 'pr:supersede', 'win32');
            expect(windows.powershellPath).toBe(join(bin, 'powershell.exe'));
            expect(windows.psPath).toBeUndefined();
            expect(trustedSnapshotRunsDetached('pr:supersede', 'darwin')).toBe(true);
            expect(trustedSnapshotRunsDetached('pr:supersede', 'win32')).toBe(false);
        });
    }, 30_000);

    it('refuses missing process tools instead of accepting inherited forged pins', () => {
        withNativeSupersession((root, bin, env) => {
            const missing = join(root, 'missing-tools');
            mkdirSync(missing);
            symlinkSync(resolveTrustedExecutable('git'), join(missing, 'git'));
            symlinkSync(join(bin, 'gh'), join(missing, 'gh'));
            const forged = { ...env, PATH: missing, SOURDAW_TRUSTED_PS_PATH: '/forged/ps' };
            expect(() => resolveTrustedLauncherBinding(root, forged, 'pr:supersede', 'darwin')).toThrow(
                'cannot resolve trusted ps executable'
            );
            symlinkSync(resolveTrustedExecutable('git'), join(missing, 'git.exe'));
            symlinkSync(join(bin, 'gh.exe'), join(missing, 'gh.exe'));
            expect(() =>
                resolveTrustedLauncherBinding(
                    root,
                    {
                        ...forged,
                        SOURDAW_TRUSTED_POWERSHELL_PATH: '/forged/powershell.exe',
                    },
                    'pr:supersede',
                    'win32'
                )
            ).toThrow('cannot resolve trusted powershell executable');
            expect(existsSync(join(root, 'admitted.json'))).toBe(false);
        });
    }, 30_000);
});
