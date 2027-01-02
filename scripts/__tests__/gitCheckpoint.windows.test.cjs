const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

test('Git checkpoints run once with native hooks and preserve their results', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw checkpoint '));
    const repo = join(root, 'working tree');
    const runner = resolve('scripts/gitCheckpoint.ts');
    const preload = resolve('scripts/__tests__/fixtures/gitCheckpointPreload.cjs');
    const hooks = resolve('.githooks');
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-global-config') };

    mkdirSync(repo);

    function git(args) {
        const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 15000 });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    }

    async function checkpoint(label, args, expectedStatus) {
        const launches = join(root, `${label}-launches.jsonl`);
        const trace = join(root, `${label}-trace.jsonl`);
        const receipts = join(root, `${label}-receipts`);
        const result = spawnSync(process.execPath, ['--require', preload, runner, ...args], {
            cwd: repo,
            env: {
                ...env,
                CHECKPOINT_LAUNCH_LOG: launches,
                GIT_TRACE2_EVENT: trace,
                SOURDAW_CHECKPOINT_DIR: receipts,
            },
            encoding: 'utf8',
            timeout: 20000,
        });
        assert.ifError(result.error);
        assert.equal(result.status, expectedStatus, result.stderr);
        assert.doesNotMatch(result.stderr, /checkpoint receipt:/);
        assert.equal(existsSync(receipts), false);

        const readEvents = (path) => readFileSync(path, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
        const events = readEvents(launches);
        assert.equal(events.length, 2);
        assert.equal(events[0].kind, 'spawn');
        assert.equal(events[0].file, 'git');
        assert.deepEqual(events[0].args.slice(1), args);
        assert.equal(events[1].kind, 'close');
        assert.equal(events[1].code, expectedStatus);

        const gitEvents = readEvents(trace);
        const starts = gitEvents.filter((event) => event.event === 'start');
        const exits = gitEvents.filter((event) => event.event === 'exit');
        assert.ok(starts.length >= 1 && starts.length <= 16, 'bounded Git process population');
        assert.deepEqual(starts.map((event) => event.sid).sort(), exits.map((event) => event.sid).sort());

        const childStarts = gitEvents.filter((event) => event.event === 'child_start');
        const childExits = gitEvents.filter((event) => event.event === 'child_exit');
        const childKey = (event) => `${event.sid}:${event.child_id}`;
        assert.ok(childStarts.length <= 16, 'bounded Git child population');
        assert.deepEqual(childStarts.map(childKey).sort(), childExits.map(childKey).sort());
        if (args[0] === 'commit') {
            assert.ok(
                childStarts.some((event) => event.argv?.some((arg) => /[\\/]commit-msg$/.test(arg))),
                'commit-msg hook started'
            );
        }

        const settledTrace = readFileSync(trace);
        const settledLaunches = readFileSync(launches);
        await delay(250);
        assert.deepEqual(readFileSync(trace), settledTrace);
        assert.deepEqual(readFileSync(launches), settledLaunches);
        assert.equal(existsSync(receipts), false);
        return result;
    }

    try {
        git(['init']);
        git(['config', 'user.name', 'Checkpoint Test']);
        git(['config', 'user.email', 'checkpoint-test@example.invalid']);
        git(['config', 'core.hooksPath', hooks]);
        git(['commit', '--allow-empty', '-m', 'test(tooling): initialize fixture']);
        const initialHead = git(['rev-parse', 'HEAD']);
        writeFileSync(join(repo, 'song name.txt'), 'first');
        await checkpoint('add', ['add', '--', 'song name.txt'], 0);
        const staged = git(['write-tree']);
        const rejected = await checkpoint('rejected', ['commit', '-m', 'invalid subject'], 1);
        assert.match(rejected.stderr, /commit-msg: subject does not match/);
        assert.equal(git(['write-tree']), staged);
        assert.equal(git(['rev-parse', 'HEAD']), initialHead);
        const committed = await checkpoint('commit', ['commit', '-m', 'fix(tooling): exercise checkpoints'], 0);
        assert.match(committed.stdout, /exercise checkpoints/);
        assert.equal(git(['rev-parse', 'HEAD^{tree}']), staged);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
