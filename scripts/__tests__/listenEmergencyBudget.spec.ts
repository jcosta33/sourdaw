import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PS_TIMEOUT_MS, treeDependencies } from '../listening/runner/appProcessTree.ts';
import {
    emergencyTreeDependencies,
    EMERGENCY_PS_TIMEOUT_MS,
    EMERGENCY_SWITCH_CALLS,
    EMERGENCY_SWITCH_TIMEOUT_MS,
    EMERGENCY_TREE_STOP_MS,
    GUARD_TERM_GRACE_MS,
    installEmergencyHandlers,
    restoreOutput,
    type EmergencyDependencies,
    type EmergencyOutcome,
    type EmergencyState,
} from '../listening/runner/deviceSession.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';

const CONFIRMED: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };
const MARGIN_MS = 500;

describe('the emergency path fits inside the resource guard grace (#8651)', () => {
    it('reads the guard force-kill delay from the run monitor, so drift fails here', () => {
        const source = readFileSync(join(import.meta.dirname, '..', 'resource-guard', 'run-monitor.ts'), 'utf8');
        const match = /setTimeout\(\(\) => terminateTree\('SIGKILL'\), ([\d_]+)\)/u.exec(source);

        expect(match?.[1]).toBeDefined();
        expect(match?.[1]).toBe('5_000');
        expect(GUARD_TERM_GRACE_MS).toBe(Number((match?.[1] ?? '').replaceAll('_', '')));
    });

    it('spends less than the grace, with margin', () => {
        // The tree stop checks its deadline after a listing, so one listing can run past it.
        const spent =
            EMERGENCY_TREE_STOP_MS + EMERGENCY_PS_TIMEOUT_MS + EMERGENCY_SWITCH_CALLS * EMERGENCY_SWITCH_TIMEOUT_MS;

        expect(spent + MARGIN_MS).toBeLessThan(GUARD_TERM_GRACE_MS);
    });

    it('lists processes under the short emergency timeout by default', () => {
        const timeouts: number[] = [];

        const rows = emergencyTreeDependencies((_command, _args, options) => {
            timeouts.push(options.timeout);
            return { status: 0, stdout: '  4242     1  4242 S\n' };
        }).list();

        expect(timeouts).toEqual([EMERGENCY_PS_TIMEOUT_MS]);
        expect(EMERGENCY_PS_TIMEOUT_MS).toBeLessThan(PS_TIMEOUT_MS);
        expect(rows).toEqual([{ pid: 4242, ppid: 1, pgid: 4242, zombie: false }]);
    });

    it('keeps the normal listing timeout when none is given', () => {
        const timeouts: number[] = [];

        treeDependencies(undefined, (_command, _args, options) => {
            timeouts.push(options.timeout);
            return { status: 0, stdout: '' };
        }).list();

        expect(timeouts).toEqual([PS_TIMEOUT_MS]);
    });
});

describe('the emergency handlers', () => {
    const registered = new Map<string, (arg: unknown) => void>();

    afterEach(() => {
        registered.clear();
        vi.restoreAllMocks();
    });

    /** Captures the handlers instead of registering them, so no real signal path is involved. */
    function capture(): void {
        vi.spyOn(process, 'on').mockImplementation((event, listener) => {
            registered.set(String(event), listener as (arg: unknown) => void);
            return process;
        });
        vi.spyOn(process, 'off').mockImplementation((event) => {
            registered.delete(String(event));
            return process;
        });
    }

    function install(
        overrides: Partial<EmergencyDependencies> = {},
        stateOverrides: Partial<Pick<EmergencyState, 'appPid' | 'launchStarted'>> = {}
    ) {
        capture();
        const events: string[] = [];
        const roots: number[] = [];
        const timeouts: number[] = [];
        const exits: number[] = [];
        const lines: string[] = [];
        const outcomes: EmergencyOutcome[] = [];
        const remove = installEmergencyHandlers(
            {
                snapshot: { output: 'Built-in Speakers', input: 'Mic' },
                appPid: 4242,
                launchStarted: true,
                known: new Map(),
                ...stateOverrides,
                lock: {
                    path: 'lock',
                    tookOverStale: null,
                    release: () => {
                        events.push('release');
                    },
                },
            },
            {
                stopTree: (root, timeoutMs) => {
                    events.push('stop');
                    roots.push(root);
                    timeouts.push(timeoutMs);
                    return CONFIRMED;
                },
                restore: (snapshot) => {
                    events.push('restore');
                    return { ok: true, readBack: snapshot.output, error: null };
                },
                hold: () => ({ ok: true, readBack: 'BlackHole 2ch', error: null }),
                exit: (code) => {
                    events.push('exit');
                    exits.push(code);
                },
                log: (line) => lines.push(line),
                onSettled: (outcome) => {
                    events.push('settled');
                    outcomes.push(outcome);
                },
                ...overrides,
            }
        );
        return { events, roots, timeouts, exits, lines, outcomes, remove };
    }

    function fire(event: string, argument: unknown): void {
        const handler = registered.get(event);
        if (handler === undefined) {
            throw new Error(`no handler registered for ${event}`);
        }
        handler(argument);
    }

    it('handles SIGHUP, SIGINT and SIGTERM and removes them again', () => {
        const { remove } = install();

        expect([...registered.keys()]).toEqual(
            expect.arrayContaining(['SIGHUP', 'SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'])
        );
        remove();
        expect(registered.size).toBe(0);
    });

    it('stops the tree with the emergency timeout, settles, records, releases the lock and exits 2, in that order', () => {
        const { events, timeouts, exits, outcomes } = install();

        fire('SIGHUP', 'SIGHUP');

        expect(events).toEqual(['stop', 'restore', 'settled', 'release', 'exit']);
        expect(timeouts).toEqual([EMERGENCY_TREE_STOP_MS]);
        expect(exits).toEqual([2]);
        expect(outcomes[0]).toMatchObject({ reason: 'SIGHUP', settled: { held: false, restore: { ok: true } } });
    });

    it('stops the tree rooted at the learned app pid', () => {
        const { roots } = install();

        fire('SIGHUP', 'SIGHUP');

        expect(roots).toEqual([4242]);
    });

    it('holds the output, never restores and never stops a tree when a launch started without a learned pid', () => {
        const calls: string[] = [];
        const { events, outcomes } = install(
            {
                stopTree: () => {
                    throw new Error('stopTree must not be called without a pid');
                },
                restore: () => {
                    calls.push('restore');
                    return { ok: true, readBack: 'Built-in Speakers', error: null };
                },
                hold: () => {
                    calls.push('hold');
                    return { ok: true, readBack: 'BlackHole 2ch', error: null };
                },
            },
            { appPid: null, launchStarted: true }
        );

        fire('SIGTERM', 'SIGTERM');

        expect(calls).toEqual(['hold']);
        expect(events).not.toContain('stop');
        expect(outcomes[0]).toMatchObject({
            tree: { root: null, confirmed: false },
            settled: { held: true },
        });
    });

    it('restores without a tree stop when no launch ever started', () => {
        const { events, roots, outcomes } = install({}, { appPid: null, launchStarted: false });

        fire('SIGTERM', 'SIGTERM');

        expect(roots).toEqual([]);
        expect(events).toContain('restore');
        expect(outcomes[0]).toMatchObject({ tree: null, settled: { held: false } });
    });

    it.each([
        ['unhandledRejection', new Error('rejected promise')],
        ['uncaughtException', new Error('thrown error')],
    ])('cleans up when %s is the first event: stop, settle, record, release, exit 2', (event, error) => {
        const { events, exits, lines, outcomes } = install();

        fire(event, error);

        expect(events).toEqual(['stop', 'restore', 'settled', 'release', 'exit']);
        expect(exits).toEqual([2]);
        expect(lines).toContain(error.message);
        expect(outcomes[0]).toMatchObject({ reason: 'uncaught error', settled: { held: false } });
    });

    it('runs the cleanup once and logs the signals that arrive after it', () => {
        const { events, exits, lines } = install();

        fire('SIGTERM', 'SIGTERM');
        fire('SIGINT', 'SIGINT');
        fire('uncaughtException', new Error('late'));

        expect(events.filter((event) => event === 'stop')).toHaveLength(1);
        expect(exits).toEqual([2]);
        expect(lines.filter((line) => line.includes('already running or done'))).toHaveLength(2);
    });

    it('still releases the lock and exits when recording the outcome throws', () => {
        const { events, exits, lines } = install({
            onSettled: () => {
                throw new Error('disk full');
            },
        });

        fire('SIGTERM', 'SIGTERM');

        expect(events).toContain('release');
        expect(exits).toEqual([2]);
        expect(lines.join('\n')).toContain('disk full');
    });

    it('holds the output instead of restoring it when the tree is not confirmed gone', () => {
        const { events, outcomes } = install({
            stopTree: () => ({ ...CONFIRMED, survivors: [4243], confirmed: false }),
        });

        fire('SIGTERM', 'SIGTERM');

        expect(events).not.toContain('restore');
        expect(outcomes[0]?.settled.held).toBe(true);
    });
});

describe('restoring the output in the emergency path', () => {
    it('caps each SwitchAudioSource call and logs through the given writer', () => {
        const calls: Array<[string, number | undefined]> = [];
        const lines: string[] = [];

        const result = restoreOutput(
            { output: 'Built-in Speakers', input: 'Mic' },
            {
                timeoutMs: EMERGENCY_SWITCH_TIMEOUT_MS,
                log: (line) => lines.push(line),
                set: (name, timeoutMs) => {
                    calls.push([name, timeoutMs]);
                    return name;
                },
            }
        );

        expect(result.ok).toBe(true);
        expect(calls).toEqual([['Built-in Speakers', EMERGENCY_SWITCH_TIMEOUT_MS]]);
        expect(lines).toEqual(['Default output restored to "Built-in Speakers".']);
    });
});
