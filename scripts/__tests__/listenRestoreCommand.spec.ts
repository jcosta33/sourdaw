import { describe, expect, it } from 'vitest';

import { HarnessError } from '../listening/runner/harnessError.ts';
import { runListenRestore, type RestoreDependencies } from '../listening/runner/runListenRestore.ts';

import type { HeldLock } from '../listening/runner/lockFile.ts';
import type { RecoveredRestore } from '../listening/runner/pendingRecovery.ts';
import type { PendingRestore } from '../listening/runner/pendingRestore.ts';

const RESTORED: RecoveredRestore = {
    action: 'restored',
    restoreTo: 'Built-in Speakers',
    foundOutput: 'BlackHole 2ch',
    fromRunnerPid: 70_001,
    fromScenario: 'seam',
    fromRunDir: '/runs/seam',
    inputAtStart: 'Built-in Microphone',
    currentInput: 'AirPods Mic',
    message:
        'default output restored to "Built-in Speakers"; default input is "AirPods Mic", not "Built-in Microphone"',
};

const PENDING: PendingRestore = {
    runnerPid: 70_001,
    startedAt: '2026-01-01T00:00:00.000Z',
    scenario: 'seam',
    runDir: '/runs/seam',
    restoreTo: 'Built-in Speakers',
    inputAtStart: 'Built-in Microphone',
    appMarker: '/lane/electron/out/main.js',
    appPid: null,
};

/** Doubles for the lock, the recovery and the log; `events` records their order. */
function harness(overrides: Partial<RestoreDependencies> = {}) {
    const events: string[] = [];
    const lines: string[] = [];
    const lock: HeldLock = {
        path: 'lock',
        tookOverStale: null,
        release: () => {
            events.push('release');
        },
    };
    const deps: Partial<RestoreDependencies> = {
        acquire: () => {
            events.push('acquire');
            return lock;
        },
        recover: () => {
            events.push('recover');
            return RESTORED;
        },
        readOutput: () => 'Built-in Speakers',
        // A restore is owed unless a case says otherwise.
        readRecord: () => ({ kind: 'pending', pending: PENDING }),
        hold: () => {
            events.push('hold');
            return { ok: true, readBack: 'BlackHole 2ch', error: null };
        },
        log: (line) => lines.push(line),
        ...overrides,
    };
    return { events, lines, deps };
}

describe('pnpm listen:restore (#8651)', () => {
    it('restores, reports the outcome and the input, and releases the lock', () => {
        const { events, lines, deps } = harness();

        expect(runListenRestore(deps)).toBe(0);
        expect(events).toEqual(['acquire', 'recover', 'release']);
        expect(lines.join('\n')).toContain('restored to "Built-in Speakers"');
        expect(lines.join('\n')).toContain('"AirPods Mic", not "Built-in Microphone"');
    });

    it('exits 0 for an output someone already moved', () => {
        const moved: RecoveredRestore = {
            ...RESTORED,
            action: 'already-moved',
            message: 'default output already "AirPods"',
        };
        const { lines, deps } = harness({ recover: () => moved });

        expect(runListenRestore(deps)).toBe(0);
        expect(lines.join('\n')).toContain('already "AirPods"');
    });

    it('says there is nothing to restore and names the current output', () => {
        const { events, lines, deps } = harness({ recover: () => null });

        expect(runListenRestore(deps)).toBe(0);
        expect(lines).toEqual([
            'Nothing to restore: no pending-restore record. The default output is "Built-in Speakers".',
        ]);
        expect(events).toEqual(['acquire', 'release']);
    });

    it('exits 2 when there is no record but the output reads BlackHole', () => {
        const { events, lines, deps } = harness({ recover: () => null, readOutput: () => 'BlackHole 2ch' });

        expect(runListenRestore(deps)).toBe(2);
        expect(lines.join('\n')).toContain('Set the real output device by hand');
        expect(events).toEqual(['acquire', 'release']);
    });

    it('exits 2 when there is no record and the output cannot be read', () => {
        const { lines, deps } = harness({
            recover: () => null,
            readOutput: () => {
                throw new Error('SwitchAudioSource timed out');
            },
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(lines.join('\n')).toContain('could not be read (SwitchAudioSource timed out)');
    });

    it('keeps a BlackHole warning that is not reached when a record was recovered', () => {
        const { lines, deps } = harness({ readOutput: () => 'BlackHole 2ch' });

        expect(runListenRestore(deps)).toBe(0);
        expect(lines.join('\n')).not.toContain('Set the real output device');
    });

    it('exits 2 with the refusal and still releases the lock', () => {
        const { events, lines, deps } = harness({
            recover: () => {
                throw new HarnessError('its app processes are still alive (70050)');
            },
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(events).toEqual(['acquire', 'release']);
        expect(lines).toEqual(['its app processes are still alive (70050)']);
    });

    it('refuses without calling recovery when a live run holds the lock', () => {
        const { events, lines, deps } = harness();
        const held: Partial<RestoreDependencies> = {
            ...deps,
            acquire: () => {
                events.push('acquire');
                throw new HarnessError('Another live capture holds lock: pid 1');
            },
        };

        expect(runListenRestore(held)).toBe(2);
        // The output reads a real device, so it is moved onto BlackHole while the holder runs.
        expect(events).toEqual(['acquire', 'hold']);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(
            /^Another live capture holds lock: pid 1 The default output read "Built-in Speakers"; switching it to BlackHole 2ch was attempted: it reads back BlackHole 2ch/u
        );
    });

    it('leaves an output already on BlackHole alone when a live run holds the lock', () => {
        const { events, deps } = harness({
            readOutput: () => 'BlackHole 2ch',
            acquire: () => {
                throw new HarnessError('Another live capture holds lock: pid 1');
            },
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(events).toEqual([]);
    });

    it('still attempts the hold when the output cannot be read and a live run holds the lock', () => {
        const { events, lines, deps } = harness({
            readOutput: () => {
                throw new Error('SwitchAudioSource missing');
            },
            acquire: () => {
                throw new HarnessError('Another live capture holds lock: pid 1');
            },
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(events).toEqual(['hold']);
        expect(lines[0]).toContain(
            'could not be read (SwitchAudioSource missing); switching it to BlackHole 2ch was attempted'
        );
    });

    describe('a refused lock with no restore owed', () => {
        const refused = (): never => {
            throw new HarnessError('Another live capture holds lock: pid 1');
        };

        it('reports and exits 2 without switching when no pending-restore record exists', () => {
            const { events, lines, deps } = harness({ acquire: refused, readRecord: () => ({ kind: 'none' }) });

            expect(runListenRestore(deps)).toBe(2);
            expect(events).toEqual([]);
            expect(lines).toEqual([
                'Another live capture holds lock: pid 1 No pending-restore record exists, so the output was not switched.',
            ]);
        });

        it('does not switch when the record cannot be read, and says so', () => {
            const { events, lines, deps } = harness({
                acquire: refused,
                readRecord: () => {
                    throw new Error('EACCES');
                },
            });

            expect(runListenRestore(deps)).toBe(2);
            expect(events).toEqual([]);
            expect(lines[0]).toContain('could not be read (EACCES), so the output was not switched');
        });

        it('holds when the record is unreadable garbage, since a restore may still be owed', () => {
            const { events, deps } = harness({
                acquire: refused,
                readRecord: () => ({ kind: 'unreadable', text: 'garbage' }),
            });

            expect(runListenRestore(deps)).toBe(2);
            expect(events).toEqual(['hold']);
        });
    });

    it('keeps the exit code and logs the lock when releasing it fails', () => {
        const lines: string[] = [];
        const { deps } = harness({
            acquire: () => ({
                path: '/locks/live',
                tookOverStale: null,
                release: () => {
                    throw new Error('EBUSY');
                },
            }),
            log: (line) => lines.push(line),
        });

        expect(runListenRestore(deps)).toBe(0);
        expect(lines.at(-1)).toBe('Could not release the live-capture lock /locks/live: EBUSY');
    });

    it('keeps exit 2 when a refusal is followed by a failed release', () => {
        const lines: string[] = [];
        const { deps } = harness({
            acquire: () => ({
                path: '/locks/live',
                tookOverStale: null,
                release: () => {
                    throw new Error('EBUSY');
                },
            }),
            recover: () => {
                throw new HarnessError('its app processes are still alive (70050)');
            },
            log: (line) => lines.push(line),
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(lines).toHaveLength(2);
    });
});
