import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AUTHOR_LOCK_REASON, githubAuthorizationGitEnv } from '../githubAppIdentity.ts';
import { CENSUS_ATTEMPTS, laneIsActive } from '../laneActivity.ts';
import { type ShellRunner } from '../lane-removal/contracts.ts';
import { capture as nativeCapture, shellPort } from '../lane-removal/shell.ts';

function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-lane-activity-')));
    const env = githubAuthorizationGitEnv();
    const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    writeFileSync(join(root, '.gitignore'), '.agents/\n');
    writeFileSync(join(root, 'tracked'), 'original');
    git(['add', '.']);
    git(['commit', '--no-gpg-sign', '-m', 'fixture']);
    const lane = join(root, '.agents', 'worktrees', 'author');
    git(['worktree', 'add', '-b', 'fix/fixture', lane]);
    git(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
    const shell: ShellRunner = {
        capture: (command, args, options) => {
            const output = execFileSync(command, args, {
                cwd: root,
                env: options?.processClock === 'utc' ? { ...env, LC_ALL: 'C', TZ: 'UTC' } : env,
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            });
            return options?.preserveStdout ? output : output.trim();
        },
        run: (command, args) => {
            execFileSync(command, args, { cwd: root, env });
        },
    };
    return {
        root,
        lane,
        shell,
        dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
    };
}

describe.skipIf(process.platform === 'win32')('complete lane activity proof', () => {
    const uid = process.getuid?.() ?? 0;
    const catalog = `p${process.pid}\0\nfcwd\0tDIR\0n/repo\0\n`;

    describe.skipIf(process.platform === 'darwin')(
        'non-Darwin retries a census made inconclusive by host churn',
        () => {
            const live = `${process.pid} ${uid} S\n${process.ppid} ${uid} S`;
            const self = catalog;
            const parent = `p${process.ppid}\0\nfcwd\0tDIR\0n/repo\0\n`;
            const held = `${self}f7\0tREG\0n/repo/lane/held\0\n`;
            const replay = (
                catalogs: string[],
                processes: (sample: number) => string = () => live,
                targeted: ShellRunner['capture'] = () => '',
                identities: (sample: number) => string = processes
            ) => {
                let lsofCalls = 0;
                let psCalls = 0;
                let identityCalls = 0;
                const selections: string[] = [];
                const psArgs: string[][] = [];
                const shell = {
                    capture: (command: string, args: string[], options?: Parameters<ShellRunner['capture']>[2]) => {
                        if (command === 'ps') {
                            psArgs.push(args);
                            if (args[1]?.includes('lstart=')) {
                                return identities(identityCalls++)
                                    .split('\n')
                                    .map((line) => `${line} Sat Jan  1 00:00:00 2000`)
                                    .join('\n');
                            }
                            return processes(psCalls++);
                        }
                        if (args.includes('-p')) {
                            selections.push(args[args.indexOf('-p') + 1] ?? '');
                            return targeted(command, args, options);
                        }
                        return catalogs[lsofCalls++ % catalogs.length] ?? '';
                    },
                };
                return { shell, lsofCalls: () => lsofCalls, selections: () => selections, psArgs: () => psArgs };
            };

            it('returns the first conclusive absence after an attempt omitted a live process', () => {
                const census = replay([self, `${self}${parent}`]);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.lsofCalls()).toBe(2);
            });
            it('returns a lane reference observed by a later attempt', () => {
                const census = replay([self, held]);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(true);
                expect(census.lsofCalls()).toBe(2);
            });
            it('vetoes on a lane reference in an incomplete first catalog without retrying', () => {
                const census = replay([`${held}f8\0nmissing-type\0\n`, `${self}${parent}`]);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(true);
                expect(census.lsofCalls()).toBe(1);
            });
            it('never merges attempts whose union would cover every live process', () => {
                const census = replay([self, parent]);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection omitted a live process$/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            });
            it('reports the malformed catalog after the retry bound', () => {
                const census = replay(['p1']);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection was incomplete: malformed lsof catalog;/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            });
            it('throws the uncovered-successor refusal unchanged after the bound', () => {
                const gone = spawnSync(process.execPath, ['-e', '']).pid;
                const withGone = `${process.pid} ${uid} S\n${gone} ${uid} S`;
                const census = replay(
                    [self],
                    (sample) => (process.platform === 'darwin' || sample % 3 !== 2 ? withGone : live),
                    undefined,
                    () => live
                );
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * (process.platform === 'darwin' ? 2 : 1));
            });
            it('does not retry an unreadable process sample', () => {
                const census = replay([self], () => 'unreadable');
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file process inspection was incomplete$/
                );
                expect(census.lsofCalls()).toBe(0);
            });
            it('queries ps with pid, uid, and stat columns', () => {
                const census = replay([self], () => `${process.pid} ${uid} S`);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.psArgs()).toEqual([
                    ['-axo', 'pid=,uid=,stat='],
                    ['-axo', 'pid=,uid=,stat='],
                ]);
            });
            it.each(['Z', 'Z+'])(
                'treats a defunct (%s) omitted process as exited even while kill(0) succeeds',
                (stat) => {
                    const defunct = `${process.pid} ${uid} S\n${process.ppid} ${uid} ${stat}`;
                    const census = replay([self], () => defunct);
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                    expect(census.lsofCalls()).toBe(process.platform === 'darwin' ? 2 : 1);
                    expect(census.selections()).toEqual([]);
                }
            );
            it.each(['S', 'R', 'T', 'D', '?', '?+'])('still refuses a live (%s) omitted process', (stat) => {
                const running = `${process.pid} ${uid} S\n${process.ppid} ${uid} ${stat}`;
                const census = replay([self], () => running);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection omitted a live process$/
                );
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            });
            it('ignores a foreign-user process with transient ?+ stat', () => {
                const sample = `${process.pid} ${uid} S\n99999 ${uid + 1} ?+`;
                const census = replay([self], () => sample);
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.lsofCalls()).toBe(1);
            });
            it('resamples successors when a live process becomes defunct between before and after', () => {
                const gone = spawnSync(process.execPath, ['-e', '']).pid;
                const before = `${process.pid} ${uid} S\n${gone} ${uid} S`;
                const after = `${process.pid} ${uid} S\n${gone} ${uid} Z`;
                const census = replay(
                    [self],
                    (sample) => {
                        const phase = sample % (process.platform === 'darwin' ? 2 : 3);
                        if (phase === 0) {
                            return before;
                        }
                        if (phase === 1) {
                            return after;
                        }
                        return live;
                    },
                    undefined,
                    () => live
                );
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.selections()[0]).toBe(String(process.ppid));
            });
            it('treats a PID defunct in before and recycled to live in after as live', () => {
                const before = `${process.pid} ${uid} S\n${process.ppid} ${uid} Z`;
                const after = `${process.pid} ${uid} S\n${process.ppid} ${uid} S`;
                const census = replay(
                    [self],
                    (sample) => (sample === 0 ? before : after),
                    () => parent
                );
                expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([String(process.ppid)]);
            });
            it.each([
                { name: 'missing stat column', output: `${process.pid} ${uid}` },
                { name: 'invalid stat token', output: `${process.pid} ${uid} 123` },
                { name: 'defunct supervisor pid', output: `${process.pid} ${uid} Z` },
            ])('fails closed without invoking lsof when ps output has $name', ({ output }) => {
                const census = replay([self], () => output);
                expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                    /^open-file process inspection was incomplete$/
                );
                expect(census.lsofCalls()).toBe(0);
            });
            describe('inspects the processes the full catalog omitted', () => {
                const alone = `${process.pid} ${uid} S`;
                const newborn = (sample: number) => (sample % 2 === 0 ? alone : live);
                const laneCwd = `p${process.ppid}\0\nfcwd\0tDIR\0n/repo/lane\0\n`;
                const answer = (output: string) => () => output;
                // launchd adopts and reaps the orphan, so it is gone as soon as it dies.
                const startOrphan = () => {
                    const pid = Number(
                        execFileSync('/bin/sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!'], {
                            encoding: 'utf8',
                        }).trim()
                    );
                    let stopped = false;
                    const stop = () => {
                        if (stopped) {
                            return;
                        }
                        stopped = true;
                        process.kill(pid, 'SIGKILL');
                        const pause = new Int32Array(new SharedArrayBuffer(4));
                        for (let wait = 0; wait < 500; wait++) {
                            try {
                                process.kill(pid, 0);
                            } catch (error) {
                                if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                                    return;
                                }
                                throw error;
                            }
                            Atomics.wait(pause, 0, 0, 10);
                        }
                        throw new Error(`orphan ${pid} outlived SIGKILL`);
                    };
                    return { pid, stop };
                };

                it.each([
                    { name: 'a newborn', processes: newborn },
                    { name: 'an earlier process', processes: () => live },
                ])(
                    'returns absence when the direct catalog shows $name holding nothing in the lane',
                    ({ processes }) => {
                        const census = replay([self], processes, answer(parent));
                        expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                        expect(census.lsofCalls()).toBe(1);
                        expect(census.selections()).toEqual([String(process.ppid)]);
                    }
                );
                it('selects the omitted processes with an lsof call that tolerates an unmatched selection', () => {
                    const calls: Array<{ args: string[]; options: unknown }> = [];
                    const census = replay([self], newborn, (_command, args, options) => {
                        calls.push({ args, options });
                        return parent;
                    });
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                    expect(calls).toEqual([
                        {
                            args: ['-nP', '-a', '-p', String(process.ppid), '-F0pftn'],
                            options: { preserveStdout: true, unmatchedProcesses: 'allowed' },
                        },
                    ]);
                });
                it('reports a lane reference held by a process only the direct catalog observed', () => {
                    const census = replay([self], newborn, answer(laneCwd));
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(true);
                    expect(census.lsofCalls()).toBe(1);
                });
                it.each([
                    {
                        name: 'omits a live process',
                        output: self,
                        reason: /^open-file inspection omitted a live process$/,
                    },
                    {
                        name: 'is empty while the process lives',
                        output: '',
                        reason: /^open-file inspection omitted a live process$/,
                    },
                    {
                        name: 'is incomplete',
                        output: 'p1',
                        reason: /^open-file inspection was incomplete: malformed lsof catalog;/,
                    },
                ])('refuses after the bound when the direct catalog $name', ({ output, reason }) => {
                    const census = replay([self], newborn, answer(output));
                    expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(reason);
                    expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
                    expect(census.selections()).toHaveLength(CENSUS_ATTEMPTS);
                });
                it('inspects a live successor of a missed process instead of refusing it', () => {
                    const gone = spawnSync(process.execPath, ['-e', '']).pid;
                    const withGone = `${process.pid} ${uid} S\n${gone} ${uid} S`;
                    const census = replay(
                        [self],
                        (sample) => (sample === 2 ? live : withGone),
                        answer(parent),
                        () => live
                    );
                    expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                    expect(census.selections()).toEqual([String(process.ppid)]);
                });
                it('treats an omitted process that exits before the direct catalog as missed', () => {
                    const orphan = startOrphan();
                    try {
                        const omitted = `${process.pid} ${uid} S\n${orphan.pid} ${uid} S`;
                        const census = replay(
                            [self],
                            (sample) => [alone, omitted][sample] ?? alone,
                            () => {
                                orphan.stop();
                                return '';
                            },
                            () => alone
                        );
                        expect(laneIsActive('/repo/lane', census.shell)).toBe(false);
                        expect(census.lsofCalls()).toBe(process.platform === 'darwin' ? 2 : 1);
                        expect(census.selections()).toEqual([String(orphan.pid)]);
                    } finally {
                        orphan.stop();
                    }
                });
                it('resamples successors after an omitted process exits before the direct catalog', () => {
                    const orphan = startOrphan();
                    try {
                        const omitted = `${process.pid} ${uid} S\n${orphan.pid} ${uid} S`;
                        const census = replay(
                            [self],
                            (sample) => [alone, omitted, live][sample % (process.platform === 'darwin' ? 2 : 3)] ?? '',
                            () => {
                                orphan.stop();
                                return '';
                            },
                            () => live
                        );
                        expect(() => laneIsActive('/repo/lane', census.shell)).toThrow(
                            /^open-file inspection has an uncovered successor process$/
                        );
                        expect(census.selections()[1]).toBe(String(process.ppid));
                    } finally {
                        orphan.stop();
                    }
                });
            });
        }
    );
});

describe.skipIf(process.platform === 'win32')('Darwin cohort lane activity proof', () => {
    const uid = process.getuid?.() ?? 0;
    const oldBirth = 'Sat Jan  1 00:00:00 2000';
    const newBirth = 'Sun Jan  2 00:00:00 2000';
    const catalog = `p${process.pid}\0\nfcwd\0tDIR\0n/repo\0\n`;
    const entry = (pid: number, path = '/repo') => `p${pid}\0\nfcwd\0tDIR\0n${path}\0\n`;
    const identityRowFor = (user: number, pid: number, stat = 'S', birth = oldBirth) =>
        `${pid} ${user} ${stat} ${birth}`;
    const identityRow = (pid: number, stat = 'S', birth = oldBirth) => identityRowFor(uid, pid, stat, birth);
    const processRow = (pid: number, stat = 'S') => `${pid} ${uid} ${stat}`;

    function withDarwinPlatform<Result>(run: () => Result): Result {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        try {
            return run();
        } finally {
            if (platform !== undefined) {
                Object.defineProperty(process, 'platform', platform);
            }
        }
    }

    async function withDarwinPlatformAsync<Result>(run: () => Promise<Result>): Promise<Result> {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        try {
            return await run();
        } finally {
            if (platform !== undefined) {
                Object.defineProperty(process, 'platform', platform);
            }
        }
    }

    function reapedPid(): number {
        const pid = spawnSync(process.execPath, ['-e', '']).pid;
        if (!Number.isSafeInteger(pid) || pid <= 0) {
            throw new Error('reaped process inspection was incomplete');
        }
        try {
            process.kill(pid, 0);
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                return pid;
            }
            throw error;
        }
        throw new Error(`reaped process ${pid} still exists`);
    }

    async function startLiveChild() {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        const exited = once(child, 'exit');
        await once(child, 'spawn');
        const pid = child.pid;
        if (pid === undefined) {
            throw new Error('live child did not start');
        }
        return {
            pid,
            stop: async () => {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill('SIGKILL');
                }
                await exited;
            },
        };
    }

    function stopLiveChild(pid: number): void {
        try {
            process.kill(pid, 'SIGKILL');
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
                throw error;
            }
        }
        const pause = new Int32Array(new SharedArrayBuffer(4));
        for (let waited = 0; waited < 500; waited++) {
            try {
                process.kill(pid, 0);
            } catch (error) {
                if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                    return;
                }
                throw error;
            }
            Atomics.wait(pause, 0, 0, 10);
        }
    }

    function fixedClock(now: number) {
        const waits: number[] = [];
        return {
            clock: {
                now: () => now,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                },
            },
            waits,
        };
    }

    function advancingClock(now: number, onWait?: () => void) {
        let current = now;
        const waits: number[] = [];
        return {
            clock: {
                now: () => current,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                    current += milliseconds;
                    onWait?.();
                },
            },
            waits,
        };
    }

    function cohortShell(options: {
        identities: (sample: number, inspectorPid: number) => string;
        broad?: (call: number) => string;
        targeted?: ShellRunner['capture'];
    }) {
        let identitySamples = 0;
        let broadCalls = 0;
        let lsofCalls = 0;
        const selections: string[] = [];
        const targetedCalls: Array<{
            args: string[];
            options: Parameters<ShellRunner['capture']>[2];
        }> = [];
        const psArgs: string[][] = [];
        const capture: ShellRunner['capture'] = (command, args, captureOptions) => {
            if (command === 'ps') {
                psArgs.push(args);
                const sample = identitySamples++;
                const inspectorPid = 910000 + sample;
                captureOptions?.onInspectorPid?.(inspectorPid);
                return options.identities(sample, inspectorPid);
            }
            lsofCalls += 1;
            if (args.includes('-p')) {
                const selected = args[args.indexOf('-p') + 1] ?? '';
                selections.push(selected);
                targetedCalls.push({ args: [...args], options: captureOptions });
                return options.targeted?.(command, args, captureOptions) ?? '';
            }
            const call = broadCalls++;
            return options.broad?.(call) ?? catalog;
        };
        return {
            shell: { capture },
            lsofCalls: () => lsofCalls,
            broadCalls: () => broadCalls,
            selections: () => selections,
            targetedCalls: () => targetedCalls,
            psArgs: () => psArgs,
            identitySamples: () => identitySamples,
        };
    }

    function platformShell(lsof: string): Pick<ShellRunner, 'capture'> {
        return {
            capture: (command, args) => {
                if (command === 'ps') {
                    return args[1]?.includes('lstart=') ? identityRow(process.pid) : processRow(process.pid);
                }
                return lsof;
            },
        };
    }

    it('vetoes a target reference in an incomplete broad catalog', () => {
        withDarwinPlatform(() => {
            const partial = `p${process.pid}\0\nfcwd\0tDIR\0n/repo/lane/held\0\nf8\0nmissing-type\0\n`;
            expect(laneIsActive('/repo/lane', platformShell(partial))).toBe(true);
        });
    });

    it.each([
        { descriptor: 'fNOFD\0', cause: 'unreadable lsof descriptor' },
        { descriptor: 'ferr\0', cause: 'unreadable lsof descriptor' },
        { descriptor: 'fcwd\0tDIR\0nPermission denied\0', cause: 'unreadable lsof descriptor' },
        { descriptor: 'f7\0tREG\0nOperation not permitted\0', cause: 'unreadable lsof descriptor' },
        {
            descriptor: 'f7\0tREG\0n/proc/private (readlink: Permission denied)\0',
            cause: 'unreadable lsof descriptor',
        },
        { descriptor: 'f8\0nmissing-type\0', cause: 'malformed lsof catalog' },
        { descriptor: 'f8\0tREG\0tREG\0n/private/file\0', cause: 'malformed lsof catalog' },
    ])('distinguishes $cause without exposing descriptor data', ({ descriptor, cause }) => {
        withDarwinPlatform(() => {
            const output = `p${process.pid}\0\n${descriptor}\n`;
            const expected = new RegExp(
                `^open-file inspection was incomplete: ${cause}; preserve the lane ` +
                    '(until same-user visibility is complete|and inspect lsof compatibility)$'
            );
            expect(() => laneIsActive('/repo/lane', platformShell(output))).toThrow(expected);
            const busy = `${catalog}f7\0tREG\0n/repo/lane/held\0\n${descriptor}\n`;
            expect(laneIsActive('/repo/lane', platformShell(busy))).toBe(true);
        });
    });

    it('preserves admission of a typed NOFD record without a refusal marker', () => {
        withDarwinPlatform(() => {
            expect(laneIsActive('/repo/lane', platformShell(`${catalog}fNOFD\0tNOFD\0\n`))).toBe(false);
        });
    });

    it('refuses truncated, refusing, and incomplete catalogs and admits a revoked non-cwd descriptor', () => {
        withDarwinPlatform(() => {
            expect(() => laneIsActive('/repo/lane', platformShell('p1'))).toThrow('incomplete');
            expect(() =>
                laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nfcwd\0tDIR\0nPermission denied\0\n`))
            ).toThrow('incomplete');
            expect(() =>
                laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nf7\0tREG\0nPermission denied\0\n`))
            ).toThrow('incomplete');
            expect(() => laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nf8\0nmissing-type\0\n`))).toThrow(
                'incomplete'
            );
            expect(laneIsActive('/repo/lane', platformShell(`p${process.pid}\0\nf7\0tREG\0n(revoked)\0\n`))).toBe(
                false
            );
            expect(() =>
                laneIsActive('/repo/lane', {
                    capture: () => {
                        throw new Error('permission denied');
                    },
                })
            ).toThrow('permission denied');
            expect(() =>
                laneIsActive('/repo/lane', {
                    capture: (command) => (command === 'ps' ? 'unreadable' : catalog),
                })
            ).toThrow('incomplete');
        });
    });

    it('admits a complete clean catalog and observes any open file referencing the lane', () => {
        withDarwinPlatform(() => {
            expect(laneIsActive('/repo/lane', platformShell(catalog))).toBe(false);
            expect(laneIsActive('/repo/lane', platformShell(`${catalog}f7\0tREG\0n/repo/lane/held\0\n`))).toBe(true);
        });
    });

    it('waits for the second after a same-second cohort birth before crediting it', () => {
        withDarwinPlatform(() => {
            const young = 900010;
            const clock = advancingClock(Date.parse('2000-01-01T00:00:00.900Z'));
            const rows = [identityRow(process.pid), identityRow(young)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                broad: () => `${catalog}${entry(young)}`,
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(clock.waits).toEqual([100]);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
            expect(census.identitySamples()).toBe(2);
        });
    });

    it('refuses same-second identities when the clock cannot advance and never scans to credit them', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-01T00:00:00.900Z'));
            const census = cohortShell({
                identities: () => identityRow(process.pid),
                broad: () => catalog,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file inspection has an uncovered successor process$/
            );
            expect(clock.waits).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => 100));
            expect(census.broadCalls()).toBe(0);
            expect(census.lsofCalls()).toBe(0);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS);
        });
    });

    it('refuses a cohort whose credit wait would exceed the bound without scanning', () => {
        withDarwinPlatform(() => {
            const future = 900011;
            const futureBirth = 'Sat Jan  1 00:00:02 2000';
            const clock = fixedClock(Date.parse('2000-01-01T00:00:00.000Z'));
            const census = cohortShell({
                identities: () => [identityRow(process.pid), identityRow(future, 'S', futureBirth)].join('\n'),
                broad: () => `${catalog}${entry(future)}`,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file inspection has an uncovered successor process$/
            );
            expect(clock.waits).toEqual([]);
            expect(census.broadCalls()).toBe(0);
            expect(census.lsofCalls()).toBe(0);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS);
        });
    });

    it.each([
        { name: 'invalid calendar', rows: (pid: number) => identityRow(pid, 'S', 'Sat Feb 30 00:00:00 2000') },
        { name: 'unreadable output', rows: () => 'unreadable' },
        { name: 'missing supervisor', rows: () => identityRow(900101) },
        { name: 'defunct supervisor', rows: (pid: number) => identityRow(pid, 'Z') },
        {
            name: 'malformed foreign row',
            rows: (pid: number) => `${identityRow(pid)}\n${identityRowFor(uid + 1, 900103, 'S', 'not-a-birth')}`,
        },
    ])('retries an identity sample with $name and refuses without scanning', ({ rows }) => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const census = cohortShell({
                identities: () => rows(process.pid),
                broad: () => catalog,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file process inspection was incomplete$/
            );
            expect(census.lsofCalls()).toBe(0);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS);
        });
    });

    it('ignores a defunct entry born in the current second and a foreign-user process', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const zombie = 900020;
            const foreign = 900021;
            const rows = [
                identityRow(process.pid),
                identityRow(zombie, 'Z', newBirth),
                `${foreign} ${uid + 1} S ${newBirth}`,
            ].join('\n');
            const census = cohortShell({ identities: () => rows });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(clock.waits).toEqual([]);
            expect(census.broadCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
        });
    });

    it('retries an unreadable post-scan identity sample after complete catalogs', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const census = cohortShell({
                identities: (sample) => (sample % 2 === 0 ? identityRow(process.pid) : 'unreadable'),
                broad: () => catalog,
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                /^open-file process inspection was incomplete$/
            );
            expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS * 2);
        });
    });

    it('keeps a live cohort member omitted from the post-broad same-user sample unresolved', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const withMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample === 0 ? withMember : identityRow(process.pid)),
                    broad: () => catalog,
                    targeted: () => entry(child.pid, '/repo/lane'),
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(2);
                expect(census.selections()).toEqual([String(child.pid)]);
            } finally {
                await child.stop();
            }
        });
    });

    it('stays inconclusive when a live unresolved member disappears from the post-targeted sample', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const withMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample % 3 === 2 ? identityRow(process.pid) : withMember),
                    broad: () => catalog,
                    targeted: () => entry(child.pid),
                });
                expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
                expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(child.pid)));
                expect(census.identitySamples()).toBe(CENSUS_ATTEMPTS * 3);
            } finally {
                await child.stop();
            }
        });
    });

    it('resolves a cohort member whose PID is replaced by a foreign-user occupant', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
                const withCohortMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const foreignReplacement = [
                    identityRow(process.pid),
                    identityRowFor(uid + 1, child.pid, 'S', newBirth),
                ].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample === 0 ? withCohortMember : foreignReplacement),
                    broad: () => catalog,
                    targeted: () => {
                        throw new Error('unexpected scoped inspection');
                    },
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([]);
            } finally {
                await child.stop();
            }
        });
    });

    it('keeps a same-birth foreign-user occupant unresolved and inspects the PID', async () => {
        await withDarwinPlatformAsync(async () => {
            const child = await startLiveChild();
            try {
                const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
                const withCohortMember = [identityRow(process.pid), identityRow(child.pid)].join('\n');
                const foreignSameBirth = [
                    identityRow(process.pid),
                    identityRowFor(uid + 1, child.pid, 'S', oldBirth),
                ].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample === 0 ? withCohortMember : foreignSameBirth),
                    broad: () => catalog,
                    targeted: () => entry(child.pid, '/repo/lane'),
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(2);
                expect(census.selections()).toEqual([String(child.pid)]);
            } finally {
                await child.stop();
            }
        });
    });

    it('proves inactivity when a clean targeted scan covers a live cohort member omitted by the broad catalog', () => {
        withDarwinPlatform(() => {
            const holder = 900090;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                broad: () => catalog,
                targeted: () => entry(holder),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(holder)]);
            expect(census.identitySamples()).toBe(3);
        });
    });

    it('keeps a same-birth cohort member unresolved when the excluded inspector reuses its PID', () => {
        withDarwinPlatform(() => {
            const holder = 910001;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                broad: () => catalog,
                targeted: () => entry(holder),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(holder)]);
            expect(census.identitySamples()).toBe(3);
        });
    });

    it('keeps a missing cohort member unresolved when its liveness probe fails with EPERM', () => {
        withDarwinPlatform(() => {
            const member = 900088;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const originalKill = process.kill;
            const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
                if (pid === member && signal === 0) {
                    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
                }
                return originalKill.call(process, pid, signal);
            });
            try {
                const withMember = [identityRow(process.pid), identityRow(member)].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample % 3 === 0 ? withMember : identityRow(process.pid)),
                    broad: () => catalog,
                    targeted: () => '',
                });
                expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(
                    /^open-file inspection has an uncovered successor process$/
                );
                expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
                expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
                expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(member)));
                expect(probe.mock.calls.filter(([pid, signal]) => pid === member && signal === 0)).toHaveLength(
                    CENSUS_ATTEMPTS * 2
                );
            } finally {
                probe.mockRestore();
            }
        });
    });

    it('resolves a cohort member whose PID is a defunct foreign-user occupant', () => {
        withDarwinPlatform(() => {
            const member = 900089;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const originalKill = process.kill;
            const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
                if (pid === member && signal === 0) {
                    return true;
                }
                return originalKill.call(process, pid, signal);
            });
            const withMember = [identityRow(process.pid), identityRow(member)].join('\n');
            const foreignDefunct = [identityRow(process.pid), identityRowFor(uid + 1, member, 'Z', oldBirth)].join(
                '\n'
            );
            try {
                const census = cohortShell({
                    identities: (sample) => (sample % 3 === 0 ? withMember : foreignDefunct),
                    broad: () => catalog,
                    targeted: () => {
                        throw new Error('unexpected scoped inspection');
                    },
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([]);
                expect(probe.mock.calls.filter(([pid, signal]) => pid === member && signal === 0)).toHaveLength(0);
            } finally {
                probe.mockRestore();
            }
        });
    });

    it('keeps a reaped PID unresolved when a same-birth foreign-user occupant exists', () => {
        withDarwinPlatform(() => {
            const member = reapedPid();
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const withMember = [identityRow(process.pid), identityRow(member)].join('\n');
            const foreignSameBirth = [identityRow(process.pid), identityRowFor(uid + 1, member, 'S', oldBirth)].join(
                '\n'
            );
            const census = cohortShell({
                identities: (sample) => (sample % 3 === 0 ? withMember : foreignSameBirth),
                broad: () => catalog,
                targeted: () => entry(member, '/repo/lane'),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(member)]);
        });
    });

    it.each(['defunct', 'gone'] as const)(
        'detects a holder reusing a PID after a %s predecessor when the holder is live in the cohort',
        (predecessor) => {
            withDarwinPlatform(() => {
                const reused = 900030;
                const pending = 900031;
                const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
                const cleanRows = [identityRow(process.pid), identityRow(pending)];
                if (predecessor === 'defunct') {
                    cleanRows.splice(1, 0, identityRow(reused, 'Z'));
                }
                const cleanSample = cleanRows.join('\n');
                const holderRows = [
                    identityRow(process.pid),
                    identityRow(reused, 'S', newBirth),
                    identityRow(pending),
                ].join('\n');
                const census = cohortShell({
                    identities: (sample) => (sample >= 3 ? holderRows : cleanSample),
                    broad: (call) => (call === 0 ? catalog : `${catalog}${entry(reused, '/repo/lane')}`),
                    targeted: () => '',
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
                expect(census.broadCalls()).toBe(2);
                expect(census.lsofCalls()).toBe(3);
                expect(census.selections()).toEqual([String(pending)]);
            });
        }
    );

    it('does not reuse a clean observation after a holder replaces that PID before the next cohort', () => {
        withDarwinPlatform(() => {
            const reused = 900040;
            const pending = 900041;
            const covered = 900042;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const cleanRows = [identityRow(process.pid), identityRow(reused), identityRow(pending)].join('\n');
            const holderRows = [
                identityRow(process.pid),
                identityRow(reused, 'S', newBirth),
                identityRow(covered),
            ].join('\n');
            const census = cohortShell({
                identities: (sample) => (sample >= 3 ? holderRows : cleanRows),
                broad: (call) => (call === 0 ? `${catalog}${entry(reused)}` : `${catalog}${entry(covered)}`),
                targeted: (_command, args) => {
                    const selected = new Set((args[args.indexOf('-p') + 1] ?? '').split(',').map(Number));
                    return selected.has(reused) ? entry(reused, '/repo/lane') : '';
                },
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(2);
            expect(census.lsofCalls()).toBe(4);
            expect(census.selections()).toEqual([String(pending), String(reused)]);
        });
    });

    it('ignores each identity sample’s own ps child as a cohort member', () => {
        withDarwinPlatform(() => {
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const census = cohortShell({
                identities: (_sample, inspectorPid) => {
                    const rows = [identityRow(process.pid)];
                    for (let pid = 910000; pid <= inspectorPid; pid++) {
                        rows.push(identityRow(pid, 'S', newBirth));
                    }
                    return rows.join('\n');
                },
                targeted: () => {
                    throw new Error('unexpected scoped inspection');
                },
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
            expect(clock.waits).toEqual([]);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
            expect(census.identitySamples()).toBe(2);
        });
    });

    it('inspects a holder whose PID was used by an earlier inspector when it is live in the cohort', () => {
        withDarwinPlatform(() => {
            const pending = 900050;
            const reusedInspector = 910000;
            const clock = fixedClock(Date.parse('2000-01-03T00:00:00.000Z'));
            const firstAttempt = [identityRow(process.pid), identityRow(pending)].join('\n');
            const secondAttempt = [
                identityRow(process.pid),
                identityRow(pending),
                identityRow(reusedInspector, 'S', newBirth),
            ].join('\n');
            const census = cohortShell({
                identities: (sample) => (sample >= 3 ? secondAttempt : firstAttempt),
                targeted: (_command, args) => {
                    const selected = new Set((args[args.indexOf('-p') + 1] ?? '').split(',').map(Number));
                    return selected.has(reusedInspector) ? entry(reusedInspector, '/repo/lane') : '';
                },
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(2);
            expect(census.lsofCalls()).toBe(4);
            expect(
                census.selections().some((selection) => selection.split(',').map(Number).includes(reusedInspector))
            ).toBe(true);
        });
    });

    it.each([
        {
            name: 'returns an empty catalog',
            targetedOutput: () => '',
            reason: /^open-file inspection has an uncovered successor process$/,
        },
        {
            name: 'returns only other processes',
            targetedOutput: () => catalog,
            reason: /^open-file inspection has an uncovered successor process$/,
        },
        {
            name: 'returns an incomplete catalog',
            targetedOutput: () => 'p1',
            reason: /^open-file inspection was incomplete: malformed lsof catalog;/,
        },
    ])('refuses when the targeted scan $name for a live cohort holder', ({ targetedOutput, reason }) => {
        withDarwinPlatform(() => {
            const holder = 900060;
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                targeted: () => targetedOutput(),
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock.clock)).toThrow(reason);
            expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
            expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(holder)));
        });
    });

    it('vetoes a target reference in an incomplete targeted catalog before checking coverage', () => {
        withDarwinPlatform(() => {
            const holder = 900061;
            const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: () => rows,
                targeted: () => `p${holder}\0\nfcwd\0tDIR\0n/repo/lane\0\nf8\0nmissing-type\0\n`,
            });
            expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(true);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(2);
            expect(census.selections()).toEqual([String(holder)]);
            expect(census.targetedCalls()).toEqual([
                {
                    args: ['-nP', '-a', '-p', String(holder), '-F0pftn'],
                    options: { preserveStdout: true, unmatchedProcesses: 'allowed' },
                },
            ]);
        });
    });

    it.each(['gone', 'defunct', 'reused'] as const)(
        'resolves a cohort member whose identity becomes %s by the post-scan sample',
        (change) => {
            withDarwinPlatform(() => {
                const holder = change === 'gone' ? reapedPid() : 900070;
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const census = cohortShell({
                    identities: (sample) => {
                        if (sample === 0) {
                            return [identityRow(process.pid), identityRow(holder)].join('\n');
                        }
                        if (change === 'gone') {
                            return identityRow(process.pid);
                        }
                        if (change === 'defunct') {
                            return [identityRow(process.pid), identityRow(holder, 'Z')].join('\n');
                        }
                        return [identityRow(process.pid), identityRow(holder, 'S', newBirth)].join('\n');
                    },
                    targeted: () => {
                        throw new Error('unexpected scoped inspection');
                    },
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(1);
                expect(census.selections()).toEqual([]);
                expect(census.identitySamples()).toBe(2);
            });
        }
    );

    it.each(['gone', 'defunct', 'reused'] as const)(
        'resolves an unresolved cohort member whose identity becomes %s before the direct scan completes',
        (change) => {
            withDarwinPlatform(() => {
                const holder = change === 'gone' ? reapedPid() : 900071;
                const clock = fixedClock(Date.parse('2000-01-02T00:00:00.000Z'));
                const census = cohortShell({
                    identities: (sample) => {
                        if (sample < 2) {
                            return [identityRow(process.pid), identityRow(holder)].join('\n');
                        }
                        if (change === 'gone') {
                            return identityRow(process.pid);
                        }
                        if (change === 'defunct') {
                            return [identityRow(process.pid), identityRow(holder, 'Z')].join('\n');
                        }
                        return [identityRow(process.pid), identityRow(holder, 'S', newBirth)].join('\n');
                    },
                    targeted: () => '',
                });
                expect(laneIsActive('/repo/lane', census.shell, clock.clock)).toBe(false);
                expect(census.broadCalls()).toBe(1);
                expect(census.lsofCalls()).toBe(2);
                expect(census.selections()).toEqual([String(holder)]);
                expect(census.identitySamples()).toBe(3);
            });
        }
    );

    it('refuses a targeted scan whose current second cannot prove a cohort birth', () => {
        withDarwinPlatform(() => {
            const holder = 900072;
            let now = Date.parse('2000-01-01T00:00:00.900Z');
            const waits: number[] = [];
            const clock = {
                now: () => now,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                    now += milliseconds;
                },
            };
            const rows = [identityRow(process.pid), identityRow(holder)].join('\n');
            const census = cohortShell({
                identities: (sample) => {
                    if (sample % 3 === 1) {
                        now = Date.parse('2000-01-01T00:00:00.500Z');
                    }
                    return rows;
                },
                broad: () => catalog,
                targeted: () => entry(holder),
            });
            expect(() => laneIsActive('/repo/lane', census.shell, clock)).toThrow(
                /^open-file inspection has an uncovered successor process$/
            );
            expect(waits).toEqual([100, 500, 500, 500]);
            expect(census.broadCalls()).toBe(CENSUS_ATTEMPTS);
            expect(census.lsofCalls()).toBe(CENSUS_ATTEMPTS * 2);
            expect(census.selections()).toEqual(Array.from({ length: CENSUS_ATTEMPTS }, () => String(holder)));
        });
    });

    it('returns inactive for an idle lane amid unrelated churn before, during, and after the cut', () => {
        withDarwinPlatform(() => {
            const young = 900080;
            const stable = 900081;
            const exiting = reapedPid();
            const churnDuringWait = [900083, 900084];
            const churnAfterD = [900085, 900086];
            const lateArrival = 900087;
            const lateBirth = 'Sun Jan  2 00:00:01 2000';
            const waits: number[] = [];
            const current = { now: Date.parse('2000-01-02T00:00:00.900Z') };
            const clock = {
                now: () => current.now,
                wait: (milliseconds: number) => {
                    waits.push(milliseconds);
                    current.now += milliseconds;
                },
            };
            const census = cohortShell({
                identities: (sample) => {
                    const rows = [identityRow(process.pid), identityRow(stable), identityRow(young, 'S', newBirth)];
                    if (sample === 0) {
                        rows.push(identityRow(exiting));
                    } else {
                        for (const pid of [...churnDuringWait, ...churnAfterD]) {
                            rows.push(identityRow(pid, 'S', newBirth));
                        }
                        rows.push(identityRow(lateArrival, 'S', lateBirth));
                    }
                    return rows.join('\n');
                },
                broad: () =>
                    [
                        catalog,
                        entry(stable),
                        entry(young),
                        entry(exiting),
                        ...churnDuringWait.map((pid) => entry(pid)),
                        ...churnAfterD.map((pid) => entry(pid)),
                    ].join(''),
            });
            expect(laneIsActive('/repo/lane', census.shell, clock)).toBe(false);
            expect(waits).toEqual([100]);
            expect(census.broadCalls()).toBe(1);
            expect(census.lsofCalls()).toBe(1);
            expect(census.selections()).toEqual([]);
            expect(census.identitySamples()).toBe(2);
        });
    });

    it.skipIf(process.platform !== 'darwin')(
        'returns false on a real clean directory while a same-user zombie exists',
        async () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-census-zombie-')));
            const lane = join(root, 'lane');
            mkdirSync(lane);
            const parentProc = spawn(
                'python3',
                [
                    '-c',
                    'import os,time\npid=os.fork()\nif pid==0:\n os._exit(0)\nprint(pid,flush=True)\ntime.sleep(30)',
                ],
                { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
            );
            const closed = new Promise<void>((_resolve) => {
                parentProc.once('close', () => _resolve());
                parentProc.once('error', () => _resolve());
            });
            try {
                const [chunk] = await once(parentProc.stdout, 'data', { signal: AbortSignal.timeout(5_000) });
                const zombiePid = Number(String(chunk).trim());
                await vi.waitFor(
                    () => {
                        const stat = execFileSync('ps', ['-p', String(zombiePid), '-o', 'stat='], {
                            encoding: 'utf8',
                        }).trim();
                        expect(stat.startsWith('Z')).toBe(true);
                        expect(parentProc.pid).toBeDefined();
                        const births = nativeCapture('ps', ['-o', 'lstart=', '-p', `${parentProc.pid},${zombiePid}`], {
                            processClock: 'utc',
                        })
                            .trim()
                            .split('\n');
                        expect(births).toHaveLength(2);
                        for (const birth of births) {
                            const timestamp = Date.parse(`${birth.trim()} UTC`);
                            expect(Number.isFinite(timestamp)).toBe(true);
                            expect(timestamp).toBeLessThan(Math.floor(Date.now() / 1000) * 1000);
                        }
                    },
                    { timeout: 5_000 }
                );
                expect(laneIsActive(lane, { capture: nativeCapture })).toBe(false);
            } finally {
                if (parentProc.pid !== undefined && parentProc.exitCode === null && parentProc.signalCode === null) {
                    parentProc.kill('SIGKILL');
                    await closed;
                }
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'reports a real clean disposable lane inactive',
        () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-census-clean-')));
            const lane = join(root, 'lane');
            mkdirSync(lane);
            try {
                expect(laneIsActive(lane, { capture: nativeCapture })).toBe(false);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'observes a real holder whose working directory is outside the temporary worktree',
        async () => {
            const f = fixture();
            const child = spawn(
                process.execPath,
                [
                    '-e',
                    `const fs=require('node:fs');fs.openSync(${JSON.stringify(join(f.lane, 'tracked'))},'r');process.stdout.write('ready');setInterval(()=>{},1000);`,
                ],
                { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] }
            );
            try {
                await once(child.stdout, 'data');
                const native = shellPort(
                    {
                        ...f.shell,
                        capture: (command, args, options) =>
                            f.shell.capture(
                                command,
                                command === 'lsof' ? [...args, '-p', String(child.pid)] : args,
                                options
                            ),
                    },
                    f.root
                );
                expect(native.active(f.lane)).toBe(true);
            } finally {
                child.kill();
                await once(child, 'exit');
                f.dispose();
            }
        },
        30_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'reports active for a live child that inherited a lane descriptor after its parent exited',
        async () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-census-inherit-')));
            const lane = join(root, 'lane');
            mkdirSync(lane);
            const heldFile = join(lane, 'held');
            writeFileSync(heldFile, 'held');
            const parentScript = [
                "const { spawn } = require('node:child_process');",
                "const fs = require('node:fs');",
                `const fd = fs.openSync(${JSON.stringify(heldFile)}, 'r');`,
                "const child = spawn('/bin/sleep', ['300'], {",
                `    cwd: ${JSON.stringify(root)},`,
                "    stdio: ['ignore', 'ignore', 'ignore', fd],",
                '    detached: true,',
                '});',
                'child.unref();',
                'process.stdout.write(String(child.pid));',
            ].join('\n');
            const parent = spawnSync(process.execPath, ['-e', parentScript], {
                encoding: 'utf8',
                timeout: 10_000,
            });
            expect(parent.error).toBeUndefined();
            expect(parent.status).toBe(0);
            const childPid = Number(parent.stdout);
            expect(Number.isSafeInteger(childPid)).toBe(true);
            const liveChildPid = childPid;
            try {
                await vi.waitFor(
                    () => {
                        expect(process.kill(liveChildPid, 0)).toBe(true);
                        const ppid = Number(
                            execFileSync('ps', ['-o', 'ppid=', '-p', String(liveChildPid)], {
                                encoding: 'utf8',
                            }).trim()
                        );
                        expect(ppid).toBe(1);
                    },
                    { timeout: 5_000 }
                );
                const selectChild: ShellRunner['capture'] = (command, args, options) => {
                    if (command === 'ps' && args[1]?.includes('lstart=')) {
                        const output = nativeCapture(command, args, options);
                        return output
                            .split('\n')
                            .filter((line) => {
                                const pid = Number(line.trim().split(/\s+/)[0]);
                                return pid === process.pid || pid === liveChildPid;
                            })
                            .join('\n');
                    }
                    if (command === 'lsof' && !args.includes('-p')) {
                        return `p${process.pid}\0\nfcwd\0tDIR\0n${root}\0\n`;
                    }
                    return nativeCapture(command, args, options);
                };
                expect(laneIsActive(lane, { capture: selectChild })).toBe(true);
            } finally {
                stopLiveChild(liveChildPid);
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );
});

