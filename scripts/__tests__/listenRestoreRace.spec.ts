import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDefaultOutput } from '../listening/runner/audioDevices.ts';
import { createLiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { LockRefusal } from '../listening/runner/lockFile.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { runListenRestore } from '../listening/runner/runListenRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
import type { DeviceRestore } from '../listening/runner/deviceSession.ts';

// The only real switch the command could make is `setDefaultOutput`; it is mocked so any call is observed
// and nothing touches the host.
vi.mock('../listening/runner/audioDevices.ts', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../listening/runner/audioDevices.ts')>()),
    setDefaultOutput: vi.fn(),
}));

const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const CONFIRMED: TreeStop = { root: 4242, members: [4242], survivors: [], confirmed: true, error: null };

describe('pnpm listen:restore never switches the output while a live run holds the lock (#8651)', () => {
    const state = { directory: '' };

    beforeEach(() => {
        state.directory = mkdtempSync(join(tmpdir(), 'listen-restore-race-'));
    });

    afterEach(() => {
        rmSync(state.directory, { recursive: true, force: true });
    });

    /** A fake host: the default output is a variable and every switch is logged with who made it. */
    function fakeHost() {
        const host = { output: SNAPSHOT.output, switches: [] as string[] };
        const set = (who: string, name: string): string => {
            host.switches.push(`${who}:${name}`);
            host.output = name;
            return name;
        };
        return { host, set };
    }

    it('never switches the output when the lock is refused, even as the live run settles between its reads', () => {
        const restorePath = join(state.directory, 'restore.json');
        const { host, set } = fakeHost();
        const record = createRunRecord({
            scenarioId: 'race',
            scenarioPath: 'race.json',
            scenarioSha256: '0'.repeat(64),
            laneHead: 'head',
            buildInputs: [],
            lockPath: 'lock',
            restorePath,
        });
        const wiring = createLiveWiring(
            {
                record,
                runDir: state.directory,
                scenarioId: 'race',
                appMarker: '/lane/electron/out/main.js',
                lock: { path: 'lock', tookOverStale: null, release: () => undefined },
                restorePath,
            },
            {
                prepare: () => SNAPSHOT,
                install: () => () => undefined,
                switchOutput: (name) => set('live run', name),
                restore: (snapshot): DeviceRestore => {
                    const readBack = set('live run', snapshot.output);
                    return { ok: readBack === snapshot.output, readBack, error: null };
                },
                hold: (): DeviceRestore => ({ ok: true, readBack: set('live run', 'BlackHole 2ch'), error: null }),
                log: () => undefined,
            }
        );
        const lines: string[] = [];
        const recoveries: string[] = [];

        const code = runListenRestore({
            // A double, so a command that recovered on the refused path would not reach the real record.
            recover: () => {
                recoveries.push('recover');
                return null;
            },
            acquire: () => {
                throw new LockRefusal('live', 'Another live capture holds lock: pid 1');
            },
            // The live run arms before the command reads the record and settles right after it: the
            // command acts on a record that no longer stands, so it must not switch.
            readRecord: () => {
                wiring.arm();
                const state = readPendingRestore(restorePath);
                wiring.settle(CONFIRMED);
                return state;
            },
            readOutput: () => {
                throw new Error('the refused path must not read the output');
            },
            log: (line) => lines.push(line),
        });

        expect(code).toBe(2);
        expect(recoveries).toEqual([]);
        expect(setDefaultOutput).not.toHaveBeenCalled();
        expect(host.output).toBe('Built-in Speakers');
        expect(host.switches.filter((entry) => !entry.startsWith('live run:'))).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('Another live capture holds lock: pid 1');
        expect(lines[0]).toContain('restores to "Built-in Speakers"');
        expect(lines[0]).not.toContain('owns the host');
        expect(lines[0]).toContain('Rerun `pnpm listen:restore` once no listening run holds the lock.');
        expect(lines[0]).toContain('not switched');
    });
});
