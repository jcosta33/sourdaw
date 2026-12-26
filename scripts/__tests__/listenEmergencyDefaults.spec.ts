import { describe, expect, it } from 'vitest';

import {
    EMERGENCY_PS_TIMEOUT_MS,
    EMERGENCY_TREE_STOP_MS,
    EMERGENCY_SWITCH_TIMEOUT_MS,
    emergencyDefaults,
} from '../listening/runner/deviceSession.ts';

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Mic' };

/** Every host call the emergency defaults make goes through these doubles; no real ps, switch or stderr write. */
function doubles() {
    const psTimeouts: number[] = [];
    const switches: Array<[string, number | undefined]> = [];
    const writes: Array<[number, string]> = [];
    const defaults = emergencyDefaults({
        spawn: (_command, _args, options) => {
            psTimeouts.push(options.timeout);
            // The tree stop trusts only a listing that shows this running process.
            return { status: 0, stdout: `${String(process.pid)} 1 ${String(process.pid)} S\n` };
        },
        setOutput: (name, timeoutMs) => {
            switches.push([name, timeoutMs]);
            return name;
        },
        write: (fd, text) => {
            writes.push([fd, text]);
        },
    });
    return { defaults, psTimeouts, switches, writes };
}

describe('the real emergency defaults (#8651)', () => {
    it('caps every process listing of the tree stop at the emergency timeout', () => {
        const { defaults, psTimeouts } = doubles();

        const stop = defaults.stopTree(4242, 100, new Map());

        expect(stop.confirmed).toBe(true);
        expect(psTimeouts.length).toBeGreaterThan(0);
        expect(psTimeouts.every((timeout) => timeout === EMERGENCY_PS_TIMEOUT_MS)).toBe(true);
        expect(EMERGENCY_PS_TIMEOUT_MS).toBe(500);
    });

    it('gives up on a perpetual survivor at exactly the emergency tree-stop budget', () => {
        const clock = { time: 0, signals: 0 };
        const defaults = emergencyDefaults({
            // The app (pid 4242) never leaves the listing, whatever is signalled.
            spawn: () => ({
                status: 0,
                stdout: `${String(process.pid)} 1 ${String(process.pid)} S\n4242 ${String(process.pid)} 4242 S\n`,
            }),
            tree: {
                now: () => clock.time,
                sleep: (ms) => {
                    clock.time += ms;
                },
                signal: () => {
                    clock.signals += 1;
                },
            },
        });

        const stop = defaults.stopTree(4242, EMERGENCY_TREE_STOP_MS, new Map());

        expect(stop.confirmed).toBe(false);
        expect(stop.survivors).toContain(4242);
        expect(clock.time).toBe(EMERGENCY_TREE_STOP_MS);
        expect(clock.signals).toBeGreaterThan(0);
        expect(EMERGENCY_TREE_STOP_MS).toBe(1500);
    });

    it('counts a process the run already saw, though the listing no longer links it to the app (#8965)', () => {
        const clock = { time: 0 };
        const defaults = emergencyDefaults({
            spawn: () => ({
                status: 0,
                stdout: `${String(process.pid)} 1 ${String(process.pid)} S\n4243 1 4243 S\n`,
            }),
            tree: {
                now: () => clock.time,
                sleep: (ms) => {
                    clock.time += ms;
                },
                signal: () => undefined,
            },
        });

        const stop = defaults.stopTree(4242, 100, new Map([[4243, undefined]]));

        expect(stop).toMatchObject({ confirmed: false, survivors: [4243] });
    });

    it('caps the switch of a restore at the emergency timeout', () => {
        const { defaults, switches } = doubles();

        const restored = defaults.restore(SNAPSHOT, () => undefined);

        expect(restored.ok).toBe(true);
        expect(switches).toEqual([['Built-in Speakers', EMERGENCY_SWITCH_TIMEOUT_MS]]);
        expect(EMERGENCY_SWITCH_TIMEOUT_MS).toBe(1000);
    });

    it('caps the switch of a hold at the emergency timeout', () => {
        const { defaults, switches } = doubles();

        const held = defaults.hold();

        expect(held.ok).toBe(true);
        expect(switches).toEqual([['BlackHole 2ch', EMERGENCY_SWITCH_TIMEOUT_MS]]);
    });

    it('logs to stderr with a synchronous write', () => {
        const { defaults, writes } = doubles();

        defaults.log('Emergency cleanup (SIGTERM).');

        expect(writes).toEqual([[2, 'Emergency cleanup (SIGTERM).\n']]);
    });
});
