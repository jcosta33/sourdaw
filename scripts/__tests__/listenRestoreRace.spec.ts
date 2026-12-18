import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HarnessError } from '../listening/runner/harnessError.ts';
import { createLiveWiring } from '../listening/runner/liveSessionWiring.ts';
import { readPendingRestore } from '../listening/runner/pendingRestore.ts';
import { runListenRestore } from '../listening/runner/runListenRestore.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

import type { TreeStop } from '../listening/runner/appProcessTree.ts';
import type { DeviceRestore } from '../listening/runner/deviceSession.ts';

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

    it('leaves the host on the real device after the live run settles, with no switch by the command', () => {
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

        const code = runListenRestore({
            acquire: () => {
                throw new HarnessError('Another live capture holds lock: pid 1');
            },
            // The live run arms between the command's reads and settles right after: the command must not
            // act on any state it saw, because the host belongs to the live run.
            readRecord: () => {
                wiring.arm();
                return readPendingRestore(restorePath);
            },
            readOutput: () => {
                wiring.settle(CONFIRMED);
                return host.output;
            },
            log: (line) => lines.push(line),
        });

        expect(code).toBe(2);
        wiring.settle(CONFIRMED);
        expect(host.output).toBe('Built-in Speakers');
        expect(host.switches.filter((entry) => !entry.startsWith('live run:'))).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('Another live capture holds lock: pid 1');
        expect(lines[0]).toContain('restores to "Built-in Speakers"');
        expect(lines[0]).toContain('live holder owns the host');
        expect(lines[0]).toContain('rerun `pnpm listen:restore`');
        expect(lines[0]).toContain('not switched');
    });
});
