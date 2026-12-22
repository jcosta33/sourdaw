import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { installEmergencyHandlers } from '../../listening/runner/deviceSession.ts';
import { createLiveWiring } from '../../listening/runner/liveSessionWiring.ts';
import { createRunRecord } from '../../listening/runner/runRecord.ts';

import type { TreeStop } from '../../listening/runner/appProcessTree.ts';
import type { DeviceRestore } from '../../listening/runner/deviceSession.ts';

/**
 * A stand-in for a live run, started by `listenGuardKill.spec.ts` so the spec can kill it the
 * way the resource guard does. It runs the production wiring (`createLiveWiring`: the pending
 * record, the real emergency handlers, the app pid update and the settle) over doubles of the
 * host: the default output is a text file, the app tree stop blocks for a while, and the
 * pending-restore record lives beside them. Nothing touches a real device, the real lock or the
 * real record path.
 *
 * argv: <directory> <slow|fast|unconfirmed> (unconfirmed: the tree stop reports a survivor)
 */
const SNAPSHOT = { output: 'Built-in Speakers', input: 'Built-in Microphone' };
const BLACKHOLE = 'BlackHole 2ch';
const SLOW_TREE_STOP_MS = 2000;
const APP_PID = 4242;

const [directory, mode] = process.argv.slice(2);
if (directory === undefined || (mode !== 'slow' && mode !== 'fast' && mode !== 'unconfirmed')) {
    throw new Error('usage: listeningEmergencyRunner.ts <directory> <slow|fast|unconfirmed>');
}
const outputFile = join(directory, 'output.txt');
const restorePath = join(directory, 'restore.json');

function setFakeOutput(name: string): string {
    writeFileSync(outputFile, name);
    return readFileSync(outputFile, 'utf8');
}

function blockFor(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeStderr(line: string): void {
    writeSync(2, `${line}\n`);
}

function fakeTreeStop(root: number): TreeStop {
    if (mode === 'slow') {
        blockFor(SLOW_TREE_STOP_MS);
    }
    if (mode === 'unconfirmed') {
        return { root, members: [root], survivors: [4243], confirmed: false, error: null };
    }
    return { root, members: [root], survivors: [], confirmed: true, error: null };
}

function fakeRestore(snapshot: { output: string }): DeviceRestore {
    const readBack = setFakeOutput(snapshot.output);
    return { ok: readBack === snapshot.output, readBack, error: null };
}

function fakeHold(): DeviceRestore {
    const readBack = setFakeOutput(BLACKHOLE);
    return { ok: readBack === BLACKHOLE, readBack, error: null };
}

setFakeOutput(SNAPSHOT.output);
const record = createRunRecord({
    scenarioId: 'guard-kill',
    scenarioPath: 'guard-kill.json',
    scenarioSha256: '0'.repeat(64),
    laneHead: 'head',
    buildInputs: [],
    lockPath: join(directory, 'lock'),
    restorePath,
});

const wiring = createLiveWiring(
    {
        record,
        runDir: directory,
        scenarioId: 'guard-kill',
        appMarker: '/fake/lane/electron/out/main.js',
        lock: { path: join(directory, 'lock'), tookOverStale: null, release: () => undefined },
        restorePath,
    },
    {
        prepare: () => SNAPSHOT,
        // The real handlers over the fake host; the wiring adds its own onSettled through overrides.
        install: (state, overrides) =>
            installEmergencyHandlers(state, {
                stopTree: fakeTreeStop,
                restore: fakeRestore,
                hold: fakeHold,
                log: writeStderr,
                ...overrides,
            }),
        switchOutput: setFakeOutput,
        restore: fakeRestore,
        hold: fakeHold,
        log: writeStderr,
    }
);

wiring.arm();
wiring.emergency.launchStarted = true;
wiring.onAppPid(APP_PID);

writeSync(1, 'ready\n');
setInterval(() => undefined, 1000);
