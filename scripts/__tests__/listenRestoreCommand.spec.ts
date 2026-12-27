import { describe, expect, it } from 'vitest';

import { HarnessError } from '../listening/runner/harnessError.ts';
import { LockRefusal, type HeldLock } from '../listening/runner/lockFile.ts';
import { runListenRestore, type RestoreDependencies } from '../listening/runner/runListenRestore.ts';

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
        expect(lines.join('\n')).toContain(
            'Set the real output device by hand once no app process of an earlier run is alive'
        );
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
        expect(lines.join('\n')).toContain(
            'could not be read (SwitchAudioSource timed out). It may be audible: mute it and check it by hand.'
        );
    });

    it('exits 0 without the "set the real output" warning when a record was recovered, whatever the output reads', () => {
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

    it('refuses without calling recovery when the lock is refused, naming the record and no holder', () => {
        const { events, lines, deps } = harness();
        const held: Partial<RestoreDependencies> = {
            ...deps,
            acquire: () => {
                events.push('acquire');
                throw new LockRefusal('live', 'Another live capture holds lock: pid 1.');
            },
        };

        expect(runListenRestore(held)).toBe(2);
        // A holder may own the host: the command reads the record only to report it.
        expect(events).toEqual(['acquire']);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toBe(
            'Another live capture holds lock: pid 1. The output was not switched. The pending-restore record says the output restores to "Built-in Speakers". Rerun `pnpm listen:restore` once no listening run holds the lock.'
        );
    });

    it('makes no live-holder claim when the lock file is invalid and a record is readable', () => {
        const { events, lines, deps } = harness({
            acquire: () => {
                throw new LockRefusal(
                    'invalid',
                    '/lock exists but is not a valid lock; remove it by hand after checking.'
                );
            },
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(events).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('is not a valid lock; remove it by hand after checking.');
        expect(lines[0]).toContain('restores to "Built-in Speakers"');
        expect(lines[0]).toContain('Follow the lock error above, then rerun `pnpm listen:restore`.');
        expect(lines[0]).not.toContain('once no listening run holds the lock');
        expect(lines[0]).not.toContain('owns the host');
        expect(lines[0]).not.toContain('The live holder');
    });

    it.each<[string, Error]>([
        ['an interrupted takeover', new LockRefusal('stale', 'Remove /lock.takeover-0 by hand.')],
        ['a lock the filesystem refused', new Error('EACCES: permission denied.')],
    ])('says to follow the lock error, not to wait for a run, after %s', (_name, refusal) => {
        const { events, lines, deps } = harness({
            acquire: () => {
                throw refusal;
            },
        });

        expect(runListenRestore(deps)).toBe(2);
        expect(events).toEqual([]);
        expect(lines).toEqual([
            `${refusal.message} The output was not switched. The pending-restore record says the output restores to "Built-in Speakers". Follow the lock error above, then rerun \`pnpm listen:restore\`.`,
        ]);
    });

    it.each([['BlackHole 2ch'], ['Built-in Speakers']])(
        'never reads or switches the output when a live run holds the lock (output %s)',
        (output) => {
            const reads: string[] = [];
            const { events, deps } = harness({
                readOutput: () => {
                    reads.push(output);
                    return output;
                },
                acquire: () => {
                    throw new LockRefusal('live', 'Another live capture holds lock: pid 1');
                },
            });

            expect(runListenRestore(deps)).toBe(2);
            expect(events).toEqual([]);
            expect(reads).toEqual([]);
        }
    );

    describe('a refused lock whose record is absent or unreadable', () => {
        const refused = (): never => {
            throw new LockRefusal('live', 'Another live capture holds lock: pid 1');
        };

        it('reports and exits 2 without switching when no pending-restore record exists', () => {
            const { events, lines, deps } = harness({ acquire: refused, readRecord: () => ({ kind: 'none' }) });

            expect(runListenRestore(deps)).toBe(2);
            expect(events).toEqual([]);
            expect(lines).toEqual([
                'Another live capture holds lock: pid 1 No pending-restore record exists. The output was not switched.',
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
            expect(lines[0]).toContain('could not be read (EACCES). The output was not switched.');
        });

        it('reports an invalid record and does not switch', () => {
            const { events, lines, deps } = harness({
                acquire: refused,
                readRecord: () => ({ kind: 'unreadable', text: 'garbage' }),
            });

            expect(runListenRestore(deps)).toBe(2);
            expect(events).toEqual([]);
            expect(lines[0]).toContain('exists but is not valid. The output was not switched.');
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
