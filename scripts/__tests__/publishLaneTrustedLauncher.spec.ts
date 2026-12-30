import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { readGuardFailureReceipt, type GuardFailureReceipt } from '../prContract.ts';
import { writeGuardFailureReceipt } from '../resourceGuard.ts';
import { trustedDependencyPaths } from '../trusted-github/command-closures.ts';

import {
    launcherFixtureOrigin,
    publishLauncherOrigin,
    writeLocalLauncher,
    writeTrustedLauncherRuntime,
} from './fixtures/trustedLauncherOrigin.ts';
import {
    BOUNDARY_LAUNCHER_CALL_COUNT,
    DEFAULT_SUMMARY,
    LAUNCHER_FIXTURE_HEADROOM_MS,
    TEST_INSTRUCTIONS,
    TRUSTED_LAUNCHER_CALL_TIMEOUT_MS,
    addLockedLane,
    fixtureGit,
    initializeRepository,
    runTrustedLanePublish,
    shSingleQuote,
} from './helpers/publishLaneFixtures.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}

function parseStringArray(text: string): string[] {
    const parsed: unknown = JSON.parse(text);
    if (!isStringArray(parsed)) {
        throw new Error('expected the pull-request write log to be a JSON array of strings');
    }
    return parsed;
}

function parsePushRecord(text: string): { cwd: string; args: string[] } {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || typeof parsed.cwd !== 'string' || !isStringArray(parsed.args)) {
        throw new Error('expected the push log to be a JSON record with a string cwd and string args');
    }
    return { cwd: parsed.cwd, args: parsed.args };
}

describe('lane publish', () => {
    // The launcher integration runs 8 sequential trusted-launcher calls against a fixture primary
    // and four lanes; POSIX sh shims avoid spawning a Node ESM process on each git/gh call, and the
    // outer budget is composed from the per-call child timeout plus fixture setup headroom.
    it(
        'guard receipt diagnostics: publishes through the protected launcher with exact lane boundaries',
        () => {
            const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-routing-'));
            const primary = join(fixtureRoot, 'primary');
            const authorizedLane = join(fixtureRoot, 'authorized-lane');
            const siblingIssueLane = join(fixtureRoot, 'sibling-issue-lane');
            const foreignIssueLane = join(fixtureRoot, 'foreign-issue-lane');
            const unlockedIssueLane = join(fixtureRoot, 'unlocked-issue-lane');
            const hostilePrimary = join(fixtureRoot, 'hostile-primary');
            const hostileLane = join(fixtureRoot, 'hostile-lane');
            const bin = join(fixtureRoot, 'bin');
            const pushLog = join(fixtureRoot, 'push.json');
            const labelLog = join(fixtureRoot, 'labels.log');
            const mintLog = join(fixtureRoot, 'mint.json');
            const eventLog = join(fixtureRoot, 'events.log');
            const pullRequestLog = join(fixtureRoot, 'pull-requests.json');
            const readLog = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
            const logLines = (path: string) => readLog(path).trim().split('\n').filter(Boolean);
            const snapshotLogs = () => ({
                mint: readLog(mintLog),
                events: readLog(eventLog),
                label: readLog(labelLog),
                push: readLog(pushLog),
                pullRequest: readLog(pullRequestLog),
            });
            try {
                initializeRepository(primary);
                mkdirSync(join(primary, 'scripts'), { recursive: true });
                for (const path of trustedDependencyPaths('lane:publish')) {
                    mkdirSync(dirname(join(primary, path)), { recursive: true });
                    const fixtureSource = readFileSync(join(import.meta.dirname, '../..', path), 'utf8');
                    let fetchFixture = '';
                    if (path === 'scripts/githubAppIdentity.ts') {
                        fetchFixture =
                            '\nglobalThis.fetch = async (url, init = {}) => {\n' +
                            "  if (String(url).endsWith('/access_tokens')) { const { appendFileSync } = await import('node:fs'); const body = JSON.parse(String(init.body)); appendFileSync(process.env.TEST_EVENT_LOG, 'mint\\n'); appendFileSync(process.env.TEST_MINT_LOG, JSON.stringify(body) + '\\n'); return new Response(JSON.stringify({ token: 'ghs_minted', permissions: body.permissions }), { status: 201 }); }\n" +
                            "  if (String(url).endsWith('/app')) return new Response(JSON.stringify({ slug: 'renamed-author' }), { status: 200 });\n" +
                            "  if (String(url).includes('/users/')) return new Response(JSON.stringify({ login: 'renamed-author[bot]', node_id: 'BOT_kgDOEv71mA', type: 'Bot' }), { status: 200 });\n" +
                            "  return new Response('{}', { status: 404 });\n" +
                            '};\n';
                    }
                    writeFileSync(join(primary, path), fixtureSource + fetchFixture);
                }
                writeLocalLauncher(
                    join(primary, 'scripts', 'trustedGithubWriteBootstrap.ts'),
                    launcherFixtureOrigin(primary)
                );
                writeTrustedLauncherRuntime(primary);
                writeFileSync(
                    join(primary, 'package.json'),
                    JSON.stringify({
                        type: 'module',
                        private: true,
                        scripts: { 'lane:publish': 'node scripts/trustedGithubWriteBootstrap.ts lane:publish' },
                    })
                );
                fixtureGit(primary, ['add', '.']);
                fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: trusted publisher']);
                fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
                publishLauncherOrigin((args) => fixtureGit(primary, args), launcherFixtureOrigin(primary));
                const fixtureBase = fixtureGit(primary, ['rev-parse', 'HEAD']);
                addLockedLane(primary, siblingIssueLane, 'agent/12/sibling', 'sibling.txt');
                const authorizedHead = addLockedLane(
                    primary,
                    authorizedLane,
                    'agent/12/authorized',
                    '.github/workflows/fixture.yml'
                );
                const receipt: GuardFailureReceipt = {
                    version: 1,
                    lane: 'authorized-lane',
                    branch: 'agent/12/authorized',
                    headSha: authorizedHead,
                    failedAt: '2026-12-28T00:00:00.000Z',
                    reason: 'monitor',
                    command: 'pnpm',
                    args: ['test:run'],
                    profile: 'focused',
                    peakRssBytes: 100,
                    maxRssBytes: 200,
                    durationMs: 1000,
                };
                writeGuardFailureReceipt(primary, receipt);
                const receiptPath = join(primary, '.agents/guard-failures/authorized-lane.json');
                const receiptBytes = readFileSync(receiptPath);
                expect(readGuardFailureReceipt(primary, 'authorized-lane')).toEqual(receipt);
                // The lane records its authoring model at open; publish reads it back to label the PR.
                fixtureGit(primary, ['config', 'branch.agent/12/authorized.sourdaw-author-model', 'glm-5.3']);
                fixtureGit(primary, ['worktree', 'add', '-b', 'agent/12/foreign', foreignIssueLane]);
                fixtureGit(primary, ['worktree', 'lock', '--reason', 'active:foreign-author', foreignIssueLane]);
                fixtureGit(primary, ['worktree', 'add', '-b', 'agent/12/unlocked', unlockedIssueLane]);

                initializeRepository(hostilePrimary);
                writeFileSync(join(hostilePrimary, 'base.txt'), 'base\n');
                fixtureGit(hostilePrimary, ['add', 'base.txt']);
                fixtureGit(hostilePrimary, ['commit', '--no-gpg-sign', '-m', 'test: hostile base']);
                fixtureGit(hostilePrimary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
                addLockedLane(hostilePrimary, hostileLane, 'agent/12/hostile', 'ordinary.txt');

                const { privateKey } = generateKeyPairSync('rsa', {
                    modulusLength: 2048,
                    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
                    publicKeyEncoding: { type: 'spki', format: 'pem' },
                });
                writeFileSync(
                    join(primary, '.env.sourdaw-author'),
                    'SOURDAW_GITHUB_APP_ID=1\n' +
                        'SOURDAW_GITHUB_APP_INSTALLATION_ID=1\n' +
                        `SOURDAW_GITHUB_APP_PRIVATE_KEY="${privateKey.replaceAll('\n', '\\n')}"\n`
                );

                mkdirSync(bin);
                const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
                const gitWrapper = join(bin, 'git');
                const launcherOriginHref = pathToFileURL(launcherFixtureOrigin(primary)).href;
                const fetchHeadEntry = `${fixtureBase}\t\tbranch 'main' of https://github.com/jcosta33/sourdaw.git`;
                const pushJsonScript =
                    "const fs = require('node:fs'); fs.appendFileSync(process.env.TEST_PUSH_LOG, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }) + '\\n');";
                const prJsonScript =
                    "const fs = require('node:fs'); fs.appendFileSync(process.env.TEST_PR_LOG, JSON.stringify(process.argv.slice(1)) + '\\n');";
                writeFileSync(
                    gitWrapper,
                    [
                        '#!/bin/sh',
                        'set -eu',
                        "prev2=''",
                        "prev1=''",
                        "last=''",
                        'has_launcher_origin=0',
                        'has_fetch=0',
                        'has_ls_remote=0',
                        'has_push=0',
                        "git_dir=''",
                        'for arg in "$@"; do',
                        '    prev2=$prev1',
                        '    prev1=$last',
                        '    last=$arg',
                        `    if [ "$arg" = ${shSingleQuote(launcherOriginHref)} ]; then has_launcher_origin=1; fi`,
                        '    case "$arg" in',
                        '        fetch) has_fetch=1 ;;',
                        '        ls-remote) has_ls_remote=1 ;;',
                        '        push) has_push=1 ;;',
                        '        --git-dir=*) if [ -z "$git_dir" ]; then git_dir=${arg#--git-dir=}; fi ;;',
                        '    esac',
                        'done',
                        'if [ "$prev2" = "rev-parse" ] && [ "$prev1" = "--verify" ] && [ "$last" = "FETCH_HEAD^{commit}" ] && [ -n "${TEST_BASE_SHA_SEQUENCE:-}" ]; then',
                        '    counter="$TEST_BASE_SHA_COUNTER"',
                        '    idx=0',
                        '    if [ -f "$counter" ]; then IFS= read -r idx < "$counter" || true; fi',
                        '    printf \'%s\' "$((idx + 1))" > "$counter"',
                        "    selected=''",
                        '    i=0',
                        '    for sha in $TEST_BASE_SHA_SEQUENCE; do',
                        '        selected=$sha',
                        '        if [ "$i" -eq "$idx" ]; then break; fi',
                        '        i=$((i + 1))',
                        '    done',
                        '    printf \'%s\\n\' "$selected"',
                        '    exit 0',
                        'fi',
                        'if [ "$has_fetch" -eq 1 ]; then',
                        '    printf \'fetch\\n\' >> "$TEST_EVENT_LOG"',
                        '    if [ "$has_launcher_origin" -eq 0 ]; then',
                        '        if [ -z "${TEST_BASE_SHA_SEQUENCE:-}" ] && [ -n "$git_dir" ]; then',
                        `            printf '%s\\n' ${shSingleQuote(fetchHeadEntry)} > "$git_dir/FETCH_HEAD"`,
                        '        fi',
                        '        exit 0',
                        '    fi',
                        'fi',
                        'if [ "$has_ls_remote" -eq 1 ] && [ "$has_launcher_origin" -eq 0 ]; then',
                        `    printf '%s\\trefs/heads/main\\n' ${shSingleQuote('f'.repeat(40))}`,
                        '    exit 0',
                        'fi',
                        'if [ "$has_push" -eq 1 ]; then',
                        '    printf \'push\\n\' >> "$TEST_EVENT_LOG"',
                        `    exec ${shSingleQuote(process.execPath)} -e ${shSingleQuote(pushJsonScript)} -- "$@"`,
                        'fi',
                        `exec ${shSingleQuote(systemGit)} "$@"`,
                        '',
                    ].join('\n')
                );
                chmodSync(gitWrapper, 0o700);
                const ghWrapper = join(bin, 'gh');
                writeFileSync(
                    ghWrapper,
                    [
                        '#!/bin/sh',
                        'set -eu',
                        'cmd1="${1:-}"',
                        'cmd2="${2:-}"',
                        "last=''",
                        'for arg in "$@"; do last=$arg; done',
                        'if [ "$cmd1" = "repo" ]; then',
                        '    printf \'%s\\n\' "${TEST_REPOSITORY:-jcosta33/sourdaw}"',
                        'elif [ "$cmd1" = "auth" ] && [ "$cmd2" = "token" ]; then',
                        "    printf 'gho_operator\\n'",
                        'elif [ "$cmd1" = "api" ] && [ "$last" = "user" ]; then',
                        '    printf \'{"type":"User","node_id":"MDQ6VXNlcjg5NzgyNzA="}\\n\'',
                        'elif [ "$cmd1" = "api" ]; then',
                        '    case "$cmd2" in',
                        '        */issues/*) printf \'{"number":12,"isPullRequest":false}\\n\' ;;',
                        "        *) printf '[]\\n' ;;",
                        '    esac',
                        'elif [ "$cmd1" = "issue" ] && [ "$cmd2" = "view" ]; then',
                        '    printf \'{"labels":[],"milestone":null}\\n\'',
                        'elif [ "$cmd1" = "label" ] && [ "$cmd2" = "list" ]; then',
                        '    printf \'[{"name":"glm-5.3","description":"Authored by glm-5.3"}]\\n\'',
                        'elif [ "$cmd1" = "label" ] && [ "$cmd2" = "create" ]; then',
                        '    echo label-create >> "$TEST_LABEL_LOG"',
                        '    exit 0',
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "list" ]; then',
                        "    printf '[]\\n'",
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "view" ]; then',
                        '    printf \'{"labels":[{"name":"glm-5.3"}],"milestone":null}\\n\'',
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "create" ]; then',
                        '    printf \'pr-write\\n\' >> "$TEST_EVENT_LOG"',
                        `    ${shSingleQuote(process.execPath)} -e ${shSingleQuote(prJsonScript)} -- "$@"`,
                        "    printf 'https://github.com/jcosta33/sourdaw/pull/88\\n'",
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "edit" ]; then',
                        '    printf \'pr-write\\n\' >> "$TEST_EVENT_LOG"',
                        `    exec ${shSingleQuote(process.execPath)} -e ${shSingleQuote(prJsonScript)} -- "$@"`,
                        'else',
                        '    printf \'unexpected gh %s\\n\' "$*" >&2',
                        '    exit 1',
                        'fi',
                        '',
                    ].join('\n')
                );
                chmodSync(ghWrapper, 0o700);
                const launcherEnv = {
                    ...process.env,
                    PATH: `${bin}:${process.env.PATH ?? ''}`,
                    GIT_DIR: join(hostilePrimary, '.git'),
                    GIT_WORK_TREE: hostileLane,
                    TEST_LABEL_LOG: labelLog,
                    TEST_PUSH_LOG: pushLog,
                    TEST_MINT_LOG: mintLog,
                    TEST_EVENT_LOG: eventLog,
                    TEST_PR_LOG: pullRequestLog,
                };
                const beforeAmbiguousIssue = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(
                        primary,
                        ['12', '--summary', DEFAULT_SUMMARY, '--test', TEST_INSTRUCTIONS],
                        launcherEnv
                    )
                ).toThrow(/expected exactly one locked author lane for issue #12/);
                // Every launcher run fetches origin/main exactly once before resolving its snapshot
                // (#4436) — a read of the remote the git shim records as a `fetch` event. The refusal
                // guarantee under test is that no authenticated write happened and that the refused
                // run performed only that one expected read, so the comparison strips exactly one
                // fetch per launcher run; mint, push, and pull-request events must still be none.
                const fetchCount = (logs: ReturnType<typeof snapshotLogs>) =>
                    logs.events.split('\n').filter((line) => line === 'fetch').length;
                const withoutSnapshotFetches = (logs: ReturnType<typeof snapshotLogs>) => ({
                    ...logs,
                    events: logs.events
                        .split('\n')
                        .filter((line) => line !== 'fetch')
                        .join('\n'),
                });
                expect(withoutSnapshotFetches(snapshotLogs())).toEqual(withoutSnapshotFetches(beforeAmbiguousIssue));
                expect(fetchCount(snapshotLogs()) - fetchCount(beforeAmbiguousIssue)).toBe(1);
                const explicitTitle = 'fix(delivery): preserve explicit publisher titles';
                runTrustedLanePublish(
                    primary,
                    [
                        '--lane',
                        authorizedLane,
                        '--title',
                        explicitTitle,
                        '--summary',
                        DEFAULT_SUMMARY,
                        '--test',
                        TEST_INSTRUCTIONS,
                    ],
                    launcherEnv
                );

                expect(readFileSync(receiptPath)).toEqual(receiptBytes);
                expect(logLines(labelLog)).toEqual(['label-create']);
                const createdPullRequest = parseStringArray(logLines(pullRequestLog)[0]!);
                expect(createdPullRequest.slice(0, 2)).toEqual(['pr', 'create']);
                expect(createdPullRequest[createdPullRequest.indexOf('--title') + 1]).toBe(explicitTitle);

                expect(JSON.parse(readFileSync(mintLog, 'utf8').trim())).toEqual({
                    permissions: { contents: 'write', pull_requests: 'write', issues: 'write', workflows: 'write' },
                });
                const push = parsePushRecord(readFileSync(pushLog, 'utf8').trim());
                const pushedRefspec = push.args.find((arg) => arg.includes(':refs/heads/'));
                expect(realpathSync(push.cwd)).toBe(realpathSync(authorizedLane));
                expect(pushedRefspec?.split(':')[0]).toBe(authorizedHead);
                expect(pushedRefspec?.split(':')[1]).toBe('refs/heads/agent/12/authorized');
                expect(push.args.some((arg) => arg.endsWith(':refs/heads/agent/12/sibling'))).toBe(false);
                expect(push.args.some((arg) => arg.endsWith(':refs/heads/agent/12/hostile'))).toBe(false);
                expect(push.args).not.toContain('--force');
                expect(push.args).not.toContain('--force-with-lease');
                const events = readFileSync(eventLog, 'utf8').trim().split('\n');
                const mintEvent = events.indexOf('mint');
                const pushEvent = events.indexOf('push');
                const pullRequestWriteEvent = events.indexOf('pr-write');
                expect(events.indexOf('fetch')).toBeLessThan(mintEvent);
                expect(
                    events.filter((event, index) => event === 'fetch' && index > mintEvent && index < pushEvent)
                ).toHaveLength(2);
                expect(events[pushEvent - 1]).toBe('fetch');
                expect(
                    events.findIndex(
                        (event, index) => event === 'fetch' && index > pushEvent && index < pullRequestWriteEvent
                    )
                ).toBeGreaterThan(pushEvent);
                expect(events[pullRequestWriteEvent - 1]).toBe('fetch');
                const beforeForeignLock = snapshotLogs();
                expect(() => runTrustedLanePublish(primary, ['--lane', foreignIssueLane], launcherEnv)).toThrow(
                    /not inside a locked author lane/
                );
                const afterForeignLock = snapshotLogs();
                expect(withoutSnapshotFetches(afterForeignLock)).toEqual(withoutSnapshotFetches(beforeForeignLock));
                expect(fetchCount(afterForeignLock) - fetchCount(beforeForeignLock)).toBe(1);

                const beforeUnlockedLane = snapshotLogs();
                expect(() => runTrustedLanePublish(primary, ['--lane', unlockedIssueLane], launcherEnv)).toThrow(
                    /not inside a locked author lane/
                );
                expect(withoutSnapshotFetches(snapshotLogs())).toEqual(withoutSnapshotFetches(beforeUnlockedLane));
                expect(fetchCount(snapshotLogs()) - fetchCount(beforeUnlockedLane)).toBe(1);

                const beforeWrongRepository = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(primary, ['--lane', authorizedLane], {
                        ...launcherEnv,
                        TEST_REPOSITORY: 'attacker/sourdaw',
                    })
                ).toThrow(/expected jcosta33\/sourdaw/);
                const afterWrongRepository = snapshotLogs();
                expect(afterWrongRepository.push).toBe(beforeWrongRepository.push);
                expect(afterWrongRepository.pullRequest).toBe(beforeWrongRepository.pullRequest);

                const changedBase = 'f'.repeat(40);
                const beforePrePushRace = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(
                        primary,
                        ['--lane', authorizedLane, '--summary', DEFAULT_SUMMARY, '--test', TEST_INSTRUCTIONS],
                        {
                            ...launcherEnv,
                            TEST_BASE_SHA_SEQUENCE: [fixtureBase, fixtureBase, changedBase].join(' '),
                            TEST_BASE_SHA_COUNTER: join(fixtureRoot, 'pre-push-base-counter'),
                        }
                    )
                ).toThrow(
                    new RegExp(
                        `before the branch push.*agent/12/authorized.*${authorizedHead}.*` +
                            `${fixtureBase}.*${changedBase}.*No remote publication write.*` +
                            'protected pnpm lane:publish'
                    )
                );
                const afterPrePushRace = snapshotLogs();
                expect(afterPrePushRace.label).toBe(beforePrePushRace.label);
                expect(afterPrePushRace.push).toBe(beforePrePushRace.push);
                expect(afterPrePushRace.pullRequest).toBe(beforePrePushRace.pullRequest);

                const labelsBeforePostPushRace = readLog(labelLog);
                const pushesBeforePostPushRace = logLines(pushLog).length;
                const pullRequestsBeforePostPushRace = readLog(pullRequestLog);
                expect(() =>
                    runTrustedLanePublish(
                        primary,
                        ['--lane', authorizedLane, '--summary', DEFAULT_SUMMARY, '--test', TEST_INSTRUCTIONS],
                        {
                            ...launcherEnv,
                            TEST_BASE_SHA_SEQUENCE: [fixtureBase, fixtureBase, fixtureBase, changedBase].join(' '),
                            TEST_BASE_SHA_COUNTER: join(fixtureRoot, 'post-push-base-counter'),
                        }
                    )
                ).toThrow(
                    new RegExp(
                        `after the remote branch step.*agent/12/authorized.*${authorizedHead}.*` +
                            `${fixtureBase}.*${changedBase}.*pushed or confirmed the exact head.*stopped before label or pull request writes.*` +
                            'Before rerunning, reconcile the remote source ref and exact PR state, head and base.*' +
                            'stop on ambiguity'
                    )
                );
                expect(readLog(labelLog)).toBe(labelsBeforePostPushRace);
                expect(logLines(pushLog)).toHaveLength(pushesBeforePostPushRace + 1);
                expect(readLog(pullRequestLog)).toBe(pullRequestsBeforePostPushRace);

                const beforeNestedPath = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(primary, ['--lane', join(authorizedLane, '.github')], launcherEnv)
                ).toThrow(/--lane must name the exact author worktree root/);
                expect(withoutSnapshotFetches(snapshotLogs())).toEqual(withoutSnapshotFetches(beforeNestedPath));
                expect(fetchCount(snapshotLogs()) - fetchCount(beforeNestedPath)).toBe(1);
                expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            } finally {
                rmSync(fixtureRoot, { recursive: true, force: true });
            }
        },
        BOUNDARY_LAUNCHER_CALL_COUNT * TRUSTED_LAUNCHER_CALL_TIMEOUT_MS + LAUNCHER_FIXTURE_HEADROOM_MS
    );
});
