import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { switchToCapture } from '../listening/runner/deviceSession.ts';
import { HarnessError, RecoveryRefusal } from '../listening/runner/harnessError.ts';
import { recoverPendingRestore, survivingMembers } from '../listening/runner/pendingRecovery.ts';
import {
    clearAfterRestore,
    readPendingRestore,
    writePendingRestore,
    type PendingRestore,
} from '../listening/runner/pendingRestore.ts';

import type { RecoveryDependencies } from '../listening/runner/pendingRecovery.ts';

/** A listing always contains this running process; recovery refuses one that does not. */
const SELF_ROW = { pid: process.pid, ppid: 1, pgid: process.pid, zombie: false };

const PENDING: PendingRestore = {
    runnerPid: 70_001,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'seam',
    runDir: '/runs/seam',
    restoreTo: 'Built-in Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: 70_002,
};

describe('the pending-restore record and the next run recovering from it (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-pending-restore-'));
    });

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    const recordPath = (): string => join(state.directory, 'restore.json');

    /** A host whose default output is a variable; every other fact is what the case needs. */
    function host(overrides: Partial<RecoveryDependencies> & { output?: string; input?: string } = {}) {
        const current = {
            output: overrides.output ?? 'BlackHole 2ch',
            input: overrides.input ?? 'Built-in Microphone',
        };
        const restores: string[] = [];
        const holds: string[] = [];
        const deps: Partial<RecoveryDependencies> = {
            hold: () => {
                holds.push(current.output);
                current.output = 'BlackHole 2ch';
                return { ok: true, readBack: 'BlackHole 2ch', error: null };
            },
            isAlive: () => false,
            list: () => [SELF_ROW],
            findByMarker: () => [],
            readOutput: () => current.output,
            readInput: () => current.input,
            restore: (snapshot) => {
                restores.push(snapshot.output);
                current.output = snapshot.output;
                return { ok: true, readBack: snapshot.output, error: null };
            },
            ...overrides,
        };
        return { deps, current, restores, holds };
    }

    describe('the record', () => {
        it('round-trips and leaves no temporary file behind', () => {
            writePendingRestore(recordPath(), PENDING);

            expect(readPendingRestore(recordPath())).toEqual({ kind: 'pending', pending: PENDING });
            expect(readdirSync(state.directory)).toEqual(['restore.json']);
        });

        it('keeps an unknown app pid as null', () => {
            writePendingRestore(recordPath(), { ...PENDING, appPid: null });

            expect(readPendingRestore(recordPath())).toMatchObject({ kind: 'pending', pending: { appPid: null } });
        });

        it('reports a missing file as none and malformed content as unreadable', () => {
            expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });

            writeFileSync(recordPath(), '{"runnerPid": "x"}');
            expect(readPendingRestore(recordPath()).kind).toBe('unreadable');

            writeFileSync(recordPath(), 'not json');
            expect(readPendingRestore(recordPath()).kind).toBe('unreadable');
        });

        it.each([
            ['not a list', { pid: 200 }],
            ['a bare pid', [200]],
            ['a pid that is not a positive integer', [{ pid: 0 }]],
            ['a start time that is not text', [{ pid: 200, start: 7 }]],
        ])('reads saved survivors that are %s as unreadable (#8965)', (_what, survivors) => {
            writeFileSync(recordPath(), JSON.stringify({ ...PENDING, survivors }));

            expect(readPendingRestore(recordPath()).kind).toBe('unreadable');
        });

        it('accepts an empty list of survivors (#8965)', () => {
            writeFileSync(recordPath(), JSON.stringify({ ...PENDING, survivors: [] }));

            expect(readPendingRestore(recordPath())).toEqual({
                kind: 'pending',
                pending: { ...PENDING, survivors: [] },
            });
        });

        it('reads a record that restores to BlackHole as unreadable', () => {
            writeFileSync(recordPath(), JSON.stringify({ ...PENDING, restoreTo: 'BlackHole 2ch' }));

            expect(readPendingRestore(recordPath()).kind).toBe('unreadable');
        });

        it('keeps the record unless a restore read back ok, and clears it then', () => {
            const settle = (held: boolean, ok: boolean): boolean => {
                writePendingRestore(recordPath(), PENDING);
                clearAfterRestore(recordPath(), { held, restore: { ok } }, () => undefined, PENDING);
                return existsSync(recordPath());
            };

            expect(settle(true, true)).toBe(true);
            expect(settle(false, false)).toBe(true);
            expect(settle(true, false)).toBe(true);
            expect(settle(false, true)).toBe(false);
        });
    });

    describe('switching to BlackHole for the capture', () => {
        it('writes the record before the switch', () => {
            const seen: boolean[] = [];

            const readBack = switchToCapture(PENDING, recordPath(), (name) => {
                seen.push(existsSync(recordPath()));
                return name;
            });

            expect(readBack).toBe('BlackHole 2ch');
            expect(seen).toEqual([true]);
        });

        it('does not switch when the record cannot be written', () => {
            // A file where the record's directory should be, so the write fails.
            const blocker = join(state.directory, 'blocker');
            writeFileSync(blocker, '');
            const switched: string[] = [];

            expect(() =>
                switchToCapture(PENDING, join(blocker, 'restore.json'), (name) => {
                    switched.push(name);
                    return name;
                })
            ).toThrow();
            expect(switched).toEqual([]);
        });
    });

    describe('recovery at the start of the next run', () => {
        it('does nothing without a record', () => {
            const { deps, restores } = host();

            expect(recoverPendingRestore(recordPath(), deps)).toBeNull();
            expect(restores).toEqual([]);
        });

        it('treats a record naming this process pid as a dead run whose pid was reused', () => {
            writePendingRestore(recordPath(), { ...PENDING, runnerPid: process.pid });
            // Alive by the probe, because this process is: only the pid comparison can make it dead.
            const { deps, restores } = host({ isAlive: () => true });

            const recovered = recoverPendingRestore(recordPath(), deps);

            expect(recovered).toMatchObject({ action: 'restored', fromRunnerPid: process.pid });
            expect(restores).toEqual(['Built-in Speakers']);
        });

        it('restores the recorded output when the runner and its app tree are gone, then clears the record', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps, current, restores } = host();

            const recovered = recoverPendingRestore(recordPath(), deps);

            expect(recovered).toMatchObject({
                action: 'restored',
                restoreTo: 'Built-in Speakers',
                fromRunnerPid: 70_001,
            });
            expect(restores).toEqual(['Built-in Speakers']);
            expect(current.output).toBe('Built-in Speakers');
            expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });
        });

        it('refuses while the recorded runner is alive', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps, restores } = host({ isAlive: (pid) => pid === PENDING.runnerPid });

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(HarnessError);
            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(
                /pid 70001\)\. A listed pid may be an unrelated process.*ps -p <pid> -o command/su
            );
            expect(restores).toEqual([]);
            expect(readPendingRestore(recordPath()).kind).toBe('pending');
        });

        it('refuses a process listing that does not contain this process', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps, restores } = host({ list: () => [{ pid: 1, ppid: 0, pgid: 1, zombie: false }] });

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(
                /cannot be proved gone \(the process listing does not contain this process\)/u
            );
            expect(restores).toEqual([]);
            expect(readPendingRestore(recordPath()).kind).toBe('pending');
        });

        it('refuses while a recorded app process is alive, naming it', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps, restores } = host({
                list: () => [SELF_ROW, { pid: 70_050, ppid: 1, pgid: 70_002, zombie: false }],
            });

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(/70050.*ps -p <pid> -o command/su);
            expect(restores).toEqual([]);
            expect(readPendingRestore(recordPath()).kind).toBe('pending');
        });

        it('refuses while a process matches the app marker', () => {
            writePendingRestore(recordPath(), { ...PENDING, appPid: null });
            const { deps, restores } = host({ findByMarker: () => [70_099] });

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(/70099/u);
            expect(restores).toEqual([]);
        });

        it('refuses when the process list or the marker search fails', () => {
            writePendingRestore(recordPath(), PENDING);
            const listFails = host({
                list: () => {
                    throw new Error('ps failed');
                },
            });
            const searchFails = host({
                findByMarker: () => {
                    throw new Error('pgrep failed');
                },
            });

            expect(() => recoverPendingRestore(recordPath(), listFails.deps)).toThrow(/cannot be proved gone/u);
            expect(() => recoverPendingRestore(recordPath(), searchFails.deps)).toThrow(/cannot be proved gone/u);
            expect(listFails.restores).toEqual([]);
            expect(searchFails.restores).toEqual([]);
        });

        it('ignores a zombie member', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps } = host({ list: () => [SELF_ROW, { pid: 70_002, ppid: 1, pgid: 70_002, zombie: true }] });

            expect(recoverPendingRestore(recordPath(), deps)).toMatchObject({ action: 'restored' });
        });

        it('clears the record without switching when someone already moved the output', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps, restores } = host({ output: 'AirPods' });

            const recovered = recoverPendingRestore(recordPath(), deps);

            expect(recovered).toMatchObject({ action: 'already-moved', foundOutput: 'AirPods' });
            expect(recovered?.message).toContain('already "AirPods"');
            expect(restores).toEqual([]);
            expect(readPendingRestore(recordPath())).toEqual({ kind: 'none' });
        });

        /** The refusal recovery throws; fails when recovery does not refuse. */
        const refusalOf = (deps: Partial<RecoveryDependencies>): RecoveryRefusal => {
            try {
                recoverPendingRestore(recordPath(), deps);
            } catch (error) {
                if (error instanceof RecoveryRefusal) {
                    return error;
                }
                throw error;
            }
            throw new Error('recovery did not refuse');
        };

        describe('a refusal while the old runner or app may be alive', () => {
            const aliveRunner = (): Partial<RecoveryDependencies> => ({ isAlive: (pid) => pid === PENDING.runnerPid });
            const aliveApp = (): Partial<RecoveryDependencies> => ({
                list: () => [SELF_ROW, { pid: 70_050, ppid: 1, pgid: 70_002, zombie: false }],
            });
            const unprovable = (): Partial<RecoveryDependencies> => ({
                list: () => {
                    throw new Error('ps failed');
                },
            });

            it.each([
                ['the runner is alive', aliveRunner],
                ['an app process is alive', aliveApp],
                ['the app cannot be proved gone', unprovable],
            ])('moves an output found on a real device onto BlackHole and says so when %s', (_name, overrides) => {
                writePendingRestore(recordPath(), PENDING);
                const { deps, holds, restores, current } = host({ output: 'AirPods', ...overrides() });

                const error = refusalOf(deps);

                expect(error.message).toMatch(
                    /The default output read "AirPods"; switching it to BlackHole 2ch was attempted: it reads back BlackHole 2ch/u
                );
                expect(error.outputHeld).toBe(true);
                expect(holds).toEqual(['AirPods']);
                expect(restores).toEqual([]);
                expect(current.output).toBe('BlackHole 2ch');
                expect(readPendingRestore(recordPath()).kind).toBe('pending');
            });

            it.each([
                ['the runner is alive', aliveRunner],
                ['an app process is alive', aliveApp],
            ])('leaves an output already on BlackHole alone when %s', (_name, overrides) => {
                writePendingRestore(recordPath(), PENDING);
                const { deps, holds } = host(overrides());

                expect(refusalOf(deps).outputHeld).toBe(true);
                expect(holds).toEqual([]);
            });

            it('says so when the move onto BlackHole fails, keeps the record and does not report it held', () => {
                writePendingRestore(recordPath(), PENDING);
                const { deps } = host({
                    output: 'AirPods',
                    ...aliveRunner(),
                    hold: () => ({ ok: false, readBack: 'AirPods', error: null }),
                });

                const error = refusalOf(deps);

                expect(error.message).toMatch(
                    /switching it to BlackHole 2ch was attempted: it failed.*mute it, or move it to BlackHole 2ch by hand/su
                );
                expect(error.outputHeld).toBe(false);
                expect(readPendingRestore(recordPath()).kind).toBe('pending');
            });

            it('still attempts the hold when the output cannot be read, and reports both results', () => {
                writePendingRestore(recordPath(), PENDING);
                const { deps, holds } = host({
                    ...aliveRunner(),
                    readOutput: () => {
                        throw new Error('SwitchAudioSource missing');
                    },
                });

                const error = refusalOf(deps);

                expect(error.message).toMatch(
                    /could not be read \(SwitchAudioSource missing\); switching it to BlackHole 2ch was attempted: it reads back BlackHole 2ch/u
                );
                expect(error.outputHeld).toBe(true);
                expect(holds).toHaveLength(1);
            });

            it('reports an unreadable output and a failed hold together, and is not held', () => {
                writePendingRestore(recordPath(), PENDING);
                const { deps } = host({
                    ...aliveRunner(),
                    readOutput: () => {
                        throw new Error('SwitchAudioSource missing');
                    },
                    hold: () => ({ ok: false, readBack: null, error: 'no such device' }),
                });

                const error = refusalOf(deps);

                expect(error.message).toMatch(
                    /could not be read \(SwitchAudioSource missing\).*failed \(read back "null", no such device\)/su
                );
                expect(error.outputHeld).toBe(false);
            });

            it('never switches on the already-moved path', () => {
                writePendingRestore(recordPath(), PENDING);
                const { deps, holds } = host({ output: 'AirPods' });

                expect(recoverPendingRestore(recordPath(), deps)).toMatchObject({ action: 'already-moved' });
                expect(holds).toEqual([]);
            });
        });

        it('reports the input next to the one at the start, and never switches it', () => {
            writePendingRestore(recordPath(), PENDING);
            const same = host();
            const changed = host({ input: 'AirPods Mic' });

            const unchanged = recoverPendingRestore(recordPath(), same.deps);
            writePendingRestore(recordPath(), PENDING);
            const moved = recoverPendingRestore(recordPath(), changed.deps);

            expect(unchanged).toMatchObject({
                inputAtStart: 'Built-in Microphone',
                currentInput: 'Built-in Microphone',
            });
            expect(unchanged?.message).toContain('as at the start');
            expect(moved).toMatchObject({ inputAtStart: 'Built-in Microphone', currentInput: 'AirPods Mic' });
            expect(moved?.message).toContain(
                '"AirPods Mic", not "Built-in Microphone" as at the start, and was left alone'
            );
            // The only switch recovery makes is the output; the input double has no setter to call.
            expect(changed.restores).toEqual(['Built-in Speakers']);
            expect(changed.current.input).toBe('AirPods Mic');
        });

        it('notes an input that cannot be read and still restores', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps } = host({
                readInput: () => {
                    throw new Error('no input');
                },
            });

            const recovered = recoverPendingRestore(recordPath(), deps);

            expect(recovered).toMatchObject({ action: 'restored', currentInput: null });
            expect(recovered?.message).toContain('could not be read');
        });

        it('keeps the record and refuses when the restore does not read back', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps } = host({ restore: () => ({ ok: false, readBack: 'BlackHole 2ch', error: null }) });

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(
                /restoring it failed.*may no longer exist.*stays held on BlackHole 2ch.*Once that is fixed and no app process of that run is alive, run `pnpm listen:restore`/su
            );
            expect(readPendingRestore(recordPath()).kind).toBe('pending');
        });

        it('refuses an unreadable record', () => {
            mkdirSync(state.directory, { recursive: true });
            writeFileSync(recordPath(), 'garbage');
            const { deps, restores } = host();

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(
                /not a valid pending-restore record\. Once no app process of an earlier listening run is alive \(command line containing `electron\/out\/main\.js`\), reset the default output to the real device by hand, then remove the record/u
            );
            expect(restores).toEqual([]);
        });

        it('ends at removing an unreadable record, since with no valid record there is nothing to restore', () => {
            mkdirSync(state.directory, { recursive: true });
            writeFileSync(recordPath(), 'garbage');
            const { deps } = host();

            expect(() => recoverPendingRestore(recordPath(), deps)).toThrow(/then remove the record\.$/u);
        });

        it('moves the output onto BlackHole when the record is unreadable and the output is on a real device', () => {
            mkdirSync(state.directory, { recursive: true });
            writeFileSync(recordPath(), 'garbage');
            const { deps, holds, current } = host({ output: 'AirPods' });

            const error = refusalOf(deps);

            expect(error.message).toMatch(
                /not a valid pending-restore record\. The default output read "AirPods"; switching it/u
            );
            expect(error.outputHeld).toBe(true);
            expect(holds).toEqual(['AirPods']);
            expect(current.output).toBe('BlackHole 2ch');
        });

        it('attempts the hold when the record is unreadable and the output cannot be read', () => {
            mkdirSync(state.directory, { recursive: true });
            writeFileSync(recordPath(), 'garbage');
            const { deps, holds } = host({
                readOutput: () => {
                    throw new Error('SwitchAudioSource missing');
                },
            });

            const error = refusalOf(deps);

            expect(error.message).toMatch(
                /could not be read \(SwitchAudioSource missing\); switching it to BlackHole 2ch was attempted/u
            );
            expect(error.outputHeld).toBe(true);
            expect(holds).toHaveLength(1);
        });

        it('leaves an unreadable record with the output already on BlackHole held and untouched', () => {
            mkdirSync(state.directory, { recursive: true });
            writeFileSync(recordPath(), 'garbage');
            const { deps, holds } = host();

            const error = refusalOf(deps);

            expect(error.outputHeld).toBe(true);
            expect(holds).toEqual([]);
        });

        it('says the output stays held when the restore itself fails and the output still reads BlackHole', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps } = host({ restore: () => ({ ok: false, readBack: 'BlackHole 2ch', error: null }) });

            const error = refusalOf(deps);

            expect(error.outputHeld).toBe(true);
            expect(error.message).toContain('The output stays held on BlackHole 2ch');
        });

        it('does not claim a hold when a failed restore left the output on a real device', () => {
            writePendingRestore(recordPath(), PENDING);
            const current = { output: 'BlackHole 2ch' };
            const { deps } = host({
                readOutput: () => current.output,
                restore: () => {
                    current.output = 'AirPods';
                    return { ok: false, readBack: 'AirPods', error: null };
                },
            });

            const error = refusalOf(deps);

            expect(error.outputHeld).toBe(false);
            expect(error.message).toContain('NOT confirmed held on BlackHole 2ch');
            expect(error.message).not.toContain('stays held');
            expect(readPendingRestore(recordPath()).kind).toBe('pending');
        });

        it('does not claim a hold when the output cannot be read after a failed restore', () => {
            writePendingRestore(recordPath(), PENDING);
            const reads = { count: 0 };
            const { deps } = host({
                readOutput: () => {
                    reads.count += 1;
                    if (reads.count > 1) {
                        throw new Error('SwitchAudioSource missing');
                    }
                    return 'BlackHole 2ch';
                },
                restore: () => ({ ok: false, readBack: null, error: 'no such device' }),
            });

            expect(refusalOf(deps).outputHeld).toBe(false);
        });

        it('does not claim the output is held when it cannot be read after the app is gone', () => {
            writePendingRestore(recordPath(), PENDING);
            const { deps } = host({
                readOutput: () => {
                    throw new Error('SwitchAudioSource missing');
                },
            });

            expect(refusalOf(deps).outputHeld).toBe(false);
        });
    });

    describe('which processes keep the old tree from counting as gone', () => {
        it('counts the app pid and its group, and a marker match that is not a zombie', () => {
            const rows = [
                { pid: 10, ppid: 1, pgid: 10, zombie: false },
                { pid: 11, ppid: 10, pgid: 10, zombie: false },
                { pid: 12, ppid: 10, pgid: 10, zombie: true },
                { pid: 13, ppid: 1, pgid: 13, zombie: false },
            ];

            expect(survivingMembers(rows, 10, [13, 12, 99])).toEqual([10, 11, 13, 99]);
            expect(survivingMembers(rows, null, [])).toEqual([]);
        });

        it('counts the recorded app pid when it is not its own group leader', () => {
            // The app was started by a launcher in another group: only the pid itself matches.
            const rows = [
                { pid: 20, ppid: 1, pgid: 5, zombie: false },
                { pid: 21, ppid: 20, pgid: 5, zombie: false },
            ];

            expect(survivingMembers(rows, 20, [])).toEqual([20]);
        });
    });
});
