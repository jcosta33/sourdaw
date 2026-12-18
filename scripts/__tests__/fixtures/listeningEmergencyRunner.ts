import { readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { installEmergencyHandlers, switchToCapture } from '../../listening/runner/deviceSession.ts';
import { recordEmergency } from '../../listening/runner/emergencyRecord.ts';
import { createRunRecord } from '../../listening/runner/runRecord.ts';

import type { TreeStop } from '../../listening/runner/appProcessTree.ts';
import type { PendingRestore } from '../../listening/runner/pendingRestore.ts';

/**
 * A stand-in for a live run, started by `listenGuardKill.spec.ts` so the spec can kill it the
 * way the resource guard does. Everything the real runner would do to the host is a double
 * in a temp directory: the default output is a text file, the app tree stop blocks for a
 * while, and the pending-restore record lives beside them. Nothing touches a real device,
 * the real lock or the real record path.
 *
 * argv: <directory> <slow|fast|unconfirmed> (unconfirmed: the tree stop reports a survivor)
 */
const SNAPSHOT_OUTPUT = 'Built-in Speakers';
const BLACKHOLE = 'BlackHole 2ch';
const SLOW_TREE_STOP_MS = 2000;

const [directory, mode] = process.argv.slice(2);
if (directory === undefined || (mode !== 'slow' && mode !== 'fast' && mode !== 'unconfirmed')) {
    throw new Error('usage: listeningEmergencyRunner.ts <directory> <slow|fast|unconfirmed>');
}
const outputFile = join(directory, 'output.txt');
const recordPath = join(directory, 'restore.json');

function setFakeOutput(name: string): string {
    writeFileSync(outputFile, name);
    return readFileSync(outputFile, 'utf8');
}

function blockFor(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

setFakeOutput(SNAPSHOT_OUTPUT);
const pending: PendingRestore = {
    runnerPid: process.pid,
    startedAt: new Date().toISOString(),
    scenario: 'guard-kill',
    runDir: directory,
    restoreTo: SNAPSHOT_OUTPUT,
    inputAtStart: 'Built-in Microphone',
    appMarker: '/fake/lane/electron/out/main.js',
    appPid: 4242,
};
const record = createRunRecord({
    scenarioId: 'guard-kill',
    scenarioPath: 'guard-kill.json',
    scenarioSha256: '0'.repeat(64),
    laneHead: 'head',
    buildInputs: [],
    lockPath: join(directory, 'lock'),
    restorePath: recordPath,
});

switchToCapture(pending, recordPath, setFakeOutput);

installEmergencyHandlers(
    {
        snapshot: { output: SNAPSHOT_OUTPUT, input: 'Built-in Microphone' },
        appPid: 4242,
        launchStarted: true,
        lock: null,
    },
    {
        stopTree: (root): TreeStop => {
            if (mode === 'slow') {
                blockFor(SLOW_TREE_STOP_MS);
            }
            if (mode === 'unconfirmed') {
                return { root, members: [root], survivors: [4243], confirmed: false, error: null };
            }
            return { root, members: [root], survivors: [], confirmed: true, error: null };
        },
        restore: (snapshot) => {
            const readBack = setFakeOutput(snapshot.output);
            return { ok: readBack === snapshot.output, readBack, error: null };
        },
        hold: () => {
            const readBack = setFakeOutput(BLACKHOLE);
            return { ok: readBack === BLACKHOLE, readBack, error: null };
        },
        onSettled: (outcome) => {
            recordEmergency(record, directory, recordPath, outcome, (line) => {
                writeSync(2, `${line}\n`);
            });
        },
    }
);

writeSync(1, 'ready\n');
setInterval(() => undefined, 1000);
