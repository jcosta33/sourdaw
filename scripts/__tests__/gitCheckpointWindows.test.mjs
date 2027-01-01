import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { checkpointAdmission, runWindowsCheckpointObserver } from '../gitCheckpointWindowsObserver.ts';
import { checkpointResultLimit, createCheckpointFile, removeCheckpointFile, writeCheckpointSnapshot } from '../gitCheckpointWindowsFiles.ts';

assert.equal(process.platform, 'win32', 'this fixture requires Windows job objects');

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-checkpoint-windows-'));
    const repo = join(root, 'repo');
    const receipts = join(root, 'receipts');
    mkdirSync(repo);
    mkdirSync(receipts);
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.toUpperCase().startsWith('GIT_') && key.toUpperCase() !== 'NODE_OPTIONS') {
            env[key] = value;
        }
    }
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = join(root, 'absent-git-config');
    env.GIT_TRACE2_EVENT = '1';
    env.SOURDAW_CHECKPOINT_DIR = receipts;
    function run(executable, args, input) {
        const result = spawnSync(executable, args, { cwd: repo, env, input, encoding: 'utf8', timeout: 30000 });
        if (result.error) {
            throw result.error;
        }
        return result;
    }
    function git(...args) {
        const result = run('git', args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    }
    let safeToRemove = true;
    function checkpoint(...args) {
        safeToRemove = false;
        const result = run(process.execPath, [resolve('scripts/gitCheckpoint.ts'), ...args]);
        const path = result.stderr.match(/checkpoint receipt: ([^\r\n]+)/)?.[1];
        assert.ok(path, result.stderr);
        const receipt = JSON.parse(readFileSync(path, 'utf8'));
        assert.equal(receipt.attempts, 1);
        for (const phase of [receipt.before, receipt.after]) {
            assert.equal(phase.ownership.proven, true, JSON.stringify(phase));
            assert.equal(phase.ownership.childExited, true);
            assert.equal(phase.ownership.active, 0);
            assert.ok(phase.ownership.total <= phase.ownership.totalProcessMonitorThreshold);
            assert.ok(phase.ownership.sampledPeakActiveProcesses <= phase.ownership.activeProcessLimit);
            assert.ok(phase.ownership.drainElapsedMs >= 0);
            assert.equal(phase.ownership.handlesReleased, true);
            assert.equal(phase.ownership.activityProven, true);
            assert.ok(phase.windowsProbeCount <= phase.ownership.directProbeLimit);
            assert.equal(phase.trace2, '1');
            assert.equal(phase.incomplete, undefined);
            assert.equal(phase.error, undefined);
        }
        safeToRemove = true;
        return { result, receipt };
    }
    function observe(request) {
        safeToRemove = false;
        const observerModule = pathToFileURL(resolve('scripts/gitCheckpointWindowsObserver.ts')).href;
        const script = resolve('scripts/gitCheckpoint.ts');
        const observationDir = join(receipts, randomUUID());
        mkdirSync(observationDir);
        const code =
            'import { runWindowsCheckpointObserver } from ' + JSON.stringify(observerModule) + ';' +
            'const result = await runWindowsCheckpointObserver(' +
            JSON.stringify(script) + ',' + JSON.stringify(JSON.stringify(request)) + ',' +
            JSON.stringify(join(observationDir, 'before-partial.json')) + '); console.log(JSON.stringify(result.evidence));';
        const result = run(process.execPath, ['--input-type=module', '-e', code]);
        assert.equal(result.status, 0, result.stderr);
        const observation = JSON.parse(result.stdout);
        safeToRemove = observation.ownership?.proven === true && observation.ownership.childExited === true;
        return observation;
    }
    return { root, repo, git, run, observe, checkpoint, canRemove: () => safeToRemove };
}

test('Windows writer admission requires known zero-start or a proved direct exit and active-zero', () => {
    const stopped = { start: 'started', activityProven: true, directExited: true, active: 0 };
    assert.equal(checkpointAdmission(stopped), 'drained');
    assert.equal(checkpointAdmission({ ...stopped, start: 'not-started' }), 'known-zero-start');
    assert.equal(checkpointAdmission({ ...stopped, start: 'unknown' }), 'unresolved');
    assert.equal(checkpointAdmission({ ...stopped, activityProven: false }), 'unresolved');
    assert.equal(checkpointAdmission({ ...stopped, directExited: false }), 'unresolved');
    assert.equal(checkpointAdmission({ ...stopped, active: 1 }), 'unresolved');
    assert.equal(checkpointAdmission({ ...stopped, active: null }), 'unresolved');
});


test('real Git writes run once and each observer job drains', () => {
    const { root, repo, git, checkpoint, canRemove } = fixture();
    try {
        git('init', '-q');
        git('config', 'user.name', 'Checkpoint Test');
        git('config', 'user.email', 'checkpoint@example.invalid');
        const hooks = join(root, 'hooks');
        mkdirSync(hooks);
        git('config', 'core.hooksPath', hooks.replaceAll('\\', '/'));
        const hook = join(hooks, 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nprintf x >> hook-ran\nexit 0\n');
        writeFileSync(join(repo, 'song.txt'), 'first');
        const added = checkpoint('add', '--', 'song.txt');
        assert.equal(added.result.status, 0, added.result.stderr);
        assert.match(added.receipt.before.sources['song.txt'].sha256, /^[a-f0-9]{64}$/);
        writeFileSync(join(repo, 'song.txt'), 'second');
        const addedAgain = checkpoint('add', '--', 'song.txt');
        assert.equal(addedAgain.result.status, 0, addedAgain.result.stderr);
        assert.notEqual(
            added.receipt.before.sources['song.txt'].sha256,
            addedAgain.receipt.before.sources['song.txt'].sha256
        );
        const committed = checkpoint('commit', '-m', 'test: checkpoint');
        assert.equal(committed.result.status, 0, committed.result.stderr);
        assert.equal(committed.receipt.after.head, git('rev-parse', 'HEAD'));
        assert.equal(readFileSync(join(repo, 'hook-ran'), 'utf8'), 'x');
        writeFileSync(hook, '#!/bin/sh\nprintf x >> hook-ran\nexit 9\n');
        const failed = checkpoint('commit', '--allow-empty', '-m', 'test: rejected');
        assert.notEqual(failed.result.status, 0);
        assert.notEqual(failed.receipt.exit.code, 0);
        assert.equal(failed.receipt.after.head, committed.receipt.after.head);
        assert.equal(readFileSync(join(repo, 'hook-ran'), 'utf8'), 'xx');
    } finally {
        if (canRemove()) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test('unavailable Windows job support leaves the real writer and hooks intact', () => {
    const { root, repo, git, run, canRemove } = fixture();
    try {
        git('init', '-q');
        git('config', 'user.name', 'Checkpoint Test');
        git('config', 'user.email', 'checkpoint@example.invalid');
        const hooks = join(root, 'hooks');
        mkdirSync(hooks);
        git('config', 'core.hooksPath', hooks.replaceAll('\\', '/'));
        writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nprintf x >> hook-ran\nexit 0\n');
        writeFileSync(join(repo, 'song.txt'), 'first');

        function withoutJob(...args) {
            const result = run(process.execPath, ['--no-experimental-ffi', resolve('scripts/gitCheckpoint.ts'), ...args]);
            assert.equal(result.status, 0, result.stderr);
            const path = result.stderr.match(/checkpoint receipt: ([^\r\n]+)/)?.[1];
            assert.ok(path, result.stderr);
            const receipt = JSON.parse(readFileSync(path, 'utf8'));
            assert.equal(receipt.attempts, 1);
            assert.equal(receipt.exit.code, 0);
            assert.match(receipt.before.error, /Windows observer job unavailable/);
            assert.match(receipt.after.error, /previous Windows observer did not complete/);
        }

        withoutJob('add', '--', 'song.txt');
        assert.equal(git('ls-files', '--', 'song.txt'), 'song.txt');
        withoutJob('commit', '-m', 'test: checkpoint without job');
        assert.equal(readFileSync(join(repo, 'hook-ran'), 'utf8'), 'x');
        assert.equal(git('log', '-1', '--format=%s'), 'test: checkpoint without job');
    } finally {
        if (canRemove()) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});


test('optional observation never runs configured clean or process filters', () => {
    const { root, repo, git, run, observe, canRemove } = fixture();
    try {
        git('init', '-q');
        git('config', 'user.name', 'Checkpoint Test');
        git('config', 'user.email', 'checkpoint@example.invalid');
        const name = 'sóng-🎹.dat';
        writeFileSync(join(repo, '.gitattributes'), '*.dat filter=checkpoint-probe\n');
        writeFileSync(join(repo, name), 'initial');
        git('add', '--', '.gitattributes', name);
        git('commit', '-qm', 'test: initial');
        writeFileSync(join(repo, name), 'staged');
        git('add', '--', name);
        writeFileSync(join(repo, name), 'worktree');
        writeFileSync(join(repo, 'untracked.txt'), 'untracked');

        const helper = join(root, 'filter.cjs');
        const cleanMarker = join(root, 'clean-marker');
        const processMarker = join(root, 'process-marker');
        writeFileSync(
            helper,
            'const fs = require("node:fs");' +
                'fs.appendFileSync(process.argv[2], process.env.GIT_OPTIONAL_LOCKS === "0" ? "observer\\n" : "control\\n");' +
                'if (process.argv[3] === "clean") process.stdin.pipe(process.stdout); else process.exit(1);'
        );
        const quote = (value) => '"' + value.replaceAll('\\', '/') + '"';
        const filter = (marker, mode) =>
            [quote(process.execPath), quote(helper), quote(marker), mode].join(' ');
        const request = {
            paths: [name],
            discover: true,
            includeIgnored: false,
            trackedOnly: false,
            conservative: true,
            includeUntracked: true,
        };
        function checkObservation() {
            const result = observe(request);
            assert.equal(result.ownership?.proven, true, JSON.stringify(result));
            assert.equal(result.ownership.active, 0);
            assert.equal(result.trace2, '1');
            assert.equal(result.sourceSelection.stagedDiscovery, 'complete');
            assert.equal(result.sourceSelection.pathspecDiscovery, 'complete');
            assert.equal(result.sourceSelection.candidateDiscovery.tracked, 'unavailable');
            assert.equal(result.sourceSelection.candidateDiscovery.untracked, 'complete');
            assert.equal(result.sources[name].sha256, createHash('sha256').update('worktree').digest('hex'));
            assert.equal(result.sources['untracked.txt'].sha256, createHash('sha256').update('untracked').digest('hex'));
            const staged = observe({ ...request, paths: [], discover: false });
            assert.equal(staged.ownership?.proven, true, JSON.stringify(staged));
            assert.equal(staged.sourceSelection.stagedDiscovery, 'complete');
            assert.equal(staged.sources[name].sha256, createHash('sha256').update('worktree').digest('hex'));
        }

        git('config', 'filter.checkpoint-probe.clean', filter(cleanMarker, 'clean'));
        checkObservation();
        assert.equal(existsSync(cleanMarker), false, 'the observer must not run the clean filter');
        const cleanControl = run('git', ['hash-object', '--path=' + name, '--stdin'], 'control');
        assert.equal(cleanControl.status, 0, cleanControl.stderr);
        const cleanLog = readFileSync(cleanMarker, 'utf8');
        assert.equal(cleanLog, 'control\n');

        git('config', 'filter.checkpoint-probe.process', filter(processMarker, 'process'));
        checkObservation();
        assert.equal(existsSync(processMarker), false, 'the observer must not run the process filter');
        assert.equal(readFileSync(cleanMarker, 'utf8'), cleanLog);
        run('git', ['hash-object', '--path=' + name, '--stdin'], 'control');
        assert.equal(readFileSync(processMarker, 'utf8'), 'control\n');
    } finally {
        if (canRemove()) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test('an unowned observer refuses before reading a request and failed observation prevents another launch', () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-checkpoint-unjoined-'));
    const observer = join(root, 'failed.mjs');
    const partial = join(root, 'before-partial.json');
    const observerModule = pathToFileURL(resolve('scripts/gitCheckpointWindowsObserver.ts')).href;
    const jobModule = pathToFileURL(resolve('scripts/gitCheckpointWindowsJob.ts')).href;
    writeFileSync(
        observer,
        'import { assertCheckpointJob } from ' + JSON.stringify(jobModule) + ';' +
            'await assertCheckpointJob(process.argv[4]); process.exit(2);'
    );
    const code =
        'import { runWindowsCheckpointObserver } from ' + JSON.stringify(observerModule) + ';' +
        'const first = await runWindowsCheckpointObserver(' + JSON.stringify(observer) + ', "{}", ' +
        JSON.stringify(partial) + ');' +
        'const second = await runWindowsCheckpointObserver(' + JSON.stringify(observer) + ', "{}", ' +
        JSON.stringify(partial) + '); console.log(JSON.stringify({ first: first.evidence, second: second.evidence }));';
    let safeToRemove = false;
    try {
        const unowned = spawnSync(
            process.execPath,
            [resolve('scripts/gitCheckpoint.ts'), '--observe', partial, 'Local\\SourdawCheckpoint-' + randomUUID()],
            { encoding: 'utf8', timeout: 15000 }
        );
        assert.notEqual(unowned.status, 0);
        assert.match(unowned.stderr, /could not open checkpoint job/);
        assert.equal(existsSync(partial + '.request'), false);
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
            encoding: 'utf8',
            timeout: 15000
        });
        assert.equal(result.status, 0, result.stderr);
        const { first, second } = JSON.parse(result.stdout);
        safeToRemove = first.ownership?.proven === true && first.ownership.childExited === true;
        assert.equal(first.incomplete, 'observer exited early');
        assert.equal(first.ownership.active, 0);
        assert.equal(first.ownership.total, 1);
        assert.match(second.error, /previous Windows observer did not complete/);
    } finally {
        if (safeToRemove) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test('empty successful output is incomplete and cannot reopen observation', () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-checkpoint-invalid-'));
    const observer = join(root, 'invalid.mjs');
    const partial = join(root, 'before-partial.json');
    const observerModule = pathToFileURL(resolve('scripts/gitCheckpointWindowsObserver.ts')).href;
    const jobModule = pathToFileURL(resolve('scripts/gitCheckpointWindowsJob.ts')).href;
    writeFileSync(
        observer,
        'import { assertCheckpointJob } from ' + JSON.stringify(jobModule) + ';\n' +
            'import { writeFileSync } from "node:fs";\n' +
            'await assertCheckpointJob(process.argv[4]);\n' +
            'writeFileSync(process.argv[3] + ".result", "{}");\n'
    );
    const code =
        'import { runWindowsCheckpointObserver } from ' + JSON.stringify(observerModule) + ';' +
        'const first = await runWindowsCheckpointObserver(' + JSON.stringify(observer) + ', "{}", ' +
        JSON.stringify(partial) + ');' +
        'const second = await runWindowsCheckpointObserver(' + JSON.stringify(observer) + ', "{}", ' +
        JSON.stringify(partial) + '); console.log(JSON.stringify({ first, second }));';
    let safeToRemove = false;
    try {
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
            encoding: 'utf8',
            timeout: 15000
        });
        assert.equal(result.status, 0, result.stderr);
        const { first, second } = JSON.parse(result.stdout);
        safeToRemove = first.evidence.ownership?.proven === true;
        assert.equal(first.admission, 'drained');
        assert.match(first.evidence.incomplete, /observer output was invalid/);
        assert.equal(first.evidence.ownership.active, 0);
        assert.equal(second.admission, 'known-zero-start');
        assert.match(second.evidence.error, /previous Windows observer did not complete/);
        assert.equal(existsSync(partial), true);
    } finally {
        if (safeToRemove) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

test('oversize snapshots preserve the preceding bounded evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-checkpoint-snapshot-'));
    try {
        const path = join(root, 'before-partial.json');
        const identity = createCheckpointFile(path, Buffer.alloc(0));
        writeCheckpointSnapshot(path, '{"head":"retained"}');
        assert.throws(() => writeCheckpointSnapshot(path, 'x'.repeat(checkpointResultLimit + 1)), /exceeds limit/);
        assert.equal(readFileSync(path, 'utf8'), '{"head":"retained"}');
        removeCheckpointFile(path, identity);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});


test('a timed out observer drains its known descendant before it can write late', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-checkpoint-job-'));
    const started = join(root, 'started');
    const late = join(root, 'late');
    const observer = join(root, 'observer.mjs');
    const jobModule = pathToFileURL(resolve('scripts/gitCheckpointWindowsJob.ts')).href;
    const grandchild =
        'const fs = require("node:fs"); const deadline = Date.now() + 6500;' +
        'fs.writeFileSync(' + JSON.stringify(started) + ', String(deadline));' +
        'setTimeout(() => fs.writeFileSync(' + JSON.stringify(late) + ', "late"), 6500);';
    const child =
        'require("node:child_process").spawn(process.execPath, ["-e", ' +
        JSON.stringify(grandchild) + '], { stdio: "ignore", windowsHide: true }); setTimeout(() => process.exit(2), 8000);';
    writeFileSync(
        observer,
        'import { assertCheckpointJob } from ' + JSON.stringify(jobModule) + ';\n' +
        'import { spawn } from "node:child_process";\n' +
        'await assertCheckpointJob(process.argv[4]);\n' +
        'spawn(process.execPath, ["-e", ' + JSON.stringify(child) + '], { stdio: "ignore", windowsHide: true });\n' +
        'setTimeout(() => process.exit(2), 8000);\n'
    );
    let safeToRemove = false;
    try {
        const inspection = await runWindowsCheckpointObserver(observer, '{}', join(root, 'before-partial.json'));
        const result = inspection.evidence;
        safeToRemove = result.ownership?.proven === true && result.ownership.childExited === true;
        assert.equal(result.incomplete, 'observer timed out', JSON.stringify(result));
        assert.equal(result.ownership.proven, true);
        assert.equal(result.ownership.start, 'started');
        assert.equal(result.ownership.activityProven, true);
        assert.equal(result.ownership.directExited, true);
        assert.equal(result.ownership.innerClosed, true);
        assert.equal(result.ownership.outerAttempted, false, 'inner close must drain the known tree');
        assert.equal(result.ownership.handlesReleased, true);
        assert.equal(result.ownership.childExited, true);
        assert.equal(result.ownership.active, 0);
        assert.ok(result.ownership.total >= 3 && result.ownership.total <= result.ownership.totalProcessMonitorThreshold);
        assert.ok(result.ownership.sampledPeakActiveProcesses > 0);
        assert.ok(result.ownership.sampledPeakActiveProcesses <= result.ownership.activeProcessLimit);
        assert.ok(result.ownership.drainElapsedMs >= 0);
        assert.equal(existsSync(started), true, 'the grandchild must have started');
        const deadline = Number(readFileSync(started, 'utf8'));
        assert.ok(Number.isSafeInteger(deadline));
        await delay(Math.max(0, deadline + 500 - Date.now()));
        assert.equal(existsSync(late), false, 'the drained grandchild must not write after timeout');
        const refused = (await runWindowsCheckpointObserver(observer, '{}', join(root, 'before-partial.json'))).evidence;
        assert.match(refused.error, /previous Windows observer did not complete/);
    } finally {
        if (safeToRemove) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});
