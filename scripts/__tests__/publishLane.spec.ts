import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { GITHUB_HTTPS_REMOTE, createGhSession, type GhSession } from '../githubAppIdentity.ts';
import { publishLane, shellPort } from '../publishLane.ts';

import {
    DEFAULT_SUMMARY,
    ISSUE_LANE,
    TEST_INSTRUCTIONS,
    fakePort,
    fixtureGit,
    fixtureGitEnv,
    githubStandInGit,
    initializeRepository,
} from './helpers/publishLaneFixtures.ts';

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'string');
}

function parseGitInvocation(line: string): string[] {
    const parsed: unknown = JSON.parse(line);
    if (!isStringArray(parsed)) {
        throw new Error('expected a Git invocation as a JSON string array');
    }
    return parsed;
}

describe('lane publish', () => {
    it('resolves the locked lane before requesting its diff-scoped publishing token', () => {
        const source = readFileSync(join(import.meta.dirname, '../publishLane.ts'), 'utf8');
        const cli = source.slice(source.indexOf('export async function runPublishLaneCli'));
        const resolveLane = cli.indexOf('resolveAuthorLane(parsed.issue, localWorktrees');
        const authenticate = cli.indexOf(
            'authenticatePublishingAuthor({\n        primaryRoot,\n        lane: { path: authenticationLane.path, branch: authenticationLane.branch },'
        );

        expect(resolveLane).toBeGreaterThanOrEqual(0);
        expect(authenticate).toBeGreaterThan(resolveLane);
        expect(cli).not.toMatch(/\bauthenticateRole\b/);
    });

    it.each(['pre-push', 'reference-transaction'])(
        'does not run a lane-controlled %s hook in the token-bearing Git child',
        (hookName) => {
            const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-hooks-'));
            const primary = join(fixtureRoot, 'primary');
            const lane = join(fixtureRoot, 'lane');
            const remote = join(fixtureRoot, 'remote.git');
            const hookMarker = join(fixtureRoot, 'hook-token');
            const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
            let session: GhSession | undefined;
            try {
                initializeRepository(primary);
                writeFileSync(join(primary, 'base.txt'), 'base\n');
                fixtureGit(primary, ['add', 'base.txt']);
                fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: hook fixture base']);
                fixtureGit(primary, ['worktree', 'add', '-b', 'agent/12/hook-proof', lane]);

                mkdirSync(join(lane, '.githooks'));
                const hook = join(lane, '.githooks', hookName);
                writeFileSync(
                    hook,
                    `#!/bin/sh\nif [ -n "$GH_TOKEN" ]; then\n  printf '%s\\n' fixture-hook-ran > ${JSON.stringify(hookMarker)}\nfi\n`
                );
                chmodSync(hook, 0o700);
                fixtureGit(lane, ['add', `.githooks/${hookName}`]);
                fixtureGit(lane, ['commit', '--no-gpg-sign', '-m', `test: add hostile ${hookName} hook`]);
                const headSha = fixtureGit(lane, ['rev-parse', 'HEAD']);
                // Activate the lane hook only after fixture commits and notes are complete.
                fixtureGit(lane, ['notes', '--ref=ai', 'add', '-m', 'fixture authorship note', headSha]);
                const notesSha = fixtureGit(lane, ['rev-parse', 'refs/notes/ai']);
                fixtureGit(primary, ['config', 'core.hooksPath', '.githooks']);

                execFileSync(systemGit, ['init', '--bare', remote], {
                    cwd: fixtureRoot,
                    env: fixtureGitEnv(),
                    encoding: 'utf8',
                });
                fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
                session = createGhSession('ghs_hook_marker', { PATH: process.env.PATH });

                expect(existsSync(hookMarker)).toBe(false);
                shellPort(session, lane, primary, { git: githubStandInGit(fixtureRoot, remote), gh: 'gh' }).push(
                    lane,
                    'agent/12/hook-proof',
                    headSha
                );

                expect(existsSync(hookMarker)).toBe(false);
                expect(fixtureGit(remote, ['rev-parse', 'refs/heads/agent/12/hook-proof'])).toBe(headSha);
                expect(fixtureGit(lane, ['rev-parse', 'refs/notes/ai'])).toBe(notesSha);
                expect(fixtureGit(remote, ['for-each-ref', '--format=%(refname)', 'refs/notes/'])).toBe('');
                expect(fixtureGit(lane, ['for-each-ref', '--format=%(refname)', 'refs/agents/'])).toBe('');
            } finally {
                session?.dispose();
                rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        }
    );

    describe('source-only publication', () => {
        function notesFixture() {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-lane-notes-'));
            const primary = join(root, 'primary');
            const peer = join(root, 'peer');
            const remote = join(root, 'remote.git');
            initializeRepository(primary);
            writeFileSync(join(primary, 'base.txt'), 'base\n');
            fixtureGit(primary, ['add', 'base.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: notes base']);
            const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            writeFileSync(join(primary, 'lane.txt'), 'lane\n');
            fixtureGit(primary, ['add', 'lane.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: notes lane']);
            const headSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(root, ['init', '--bare', remote]);
            fixtureGit(primary, ['push', remote, `${headSha}:refs/heads/main`]);
            fixtureGit(root, ['clone', '--branch', 'main', remote, peer]);
            fixtureGit(peer, ['config', 'user.name', 'Peer']);
            fixtureGit(peer, ['config', 'user.email', 'peer@example.com']);
            fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
            const session = createGhSession('ghs_hook_marker', { PATH: process.env.PATH });
            const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const standIn = githubStandInGit(root, remote);
            const push = (git = standIn) =>
                shellPort(session, primary, primary, { git, gh: 'gh' }).push(primary, 'agent/12/notes-proof', headSha);
            const note = (repository: string, target: string, message: string) => {
                fixtureGit(repository, ['notes', '--ref=ai', 'add', '-m', message, target]);
                return fixtureGit(repository, ['rev-parse', 'refs/notes/ai']);
            };
            const seed = () => {
                const sha = note(primary, baseSha, 'shared note');
                fixtureGit(primary, ['push', remote, 'refs/notes/ai:refs/notes/ai']);
                fixtureGit(peer, ['fetch', remote, 'refs/notes/ai:refs/notes/ai']);
                return sha;
            };
            return {
                root,
                primary,
                peer,
                remote,
                systemGit: standIn,
                baseSha,
                headSha,
                push,
                note,
                seed,
                warnings,
                cleanup() {
                    warnings.mockRestore();
                    session.dispose();
                    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
                },
            };
        }

        it('publishes the exact source without creating absent local AI notes', () => {
            const f = notesFixture();
            try {
                f.push();
                expect(fixtureGit(f.remote, ['rev-parse', 'refs/heads/agent/12/notes-proof'])).toBe(f.headSha);
                expect(fixtureGit(f.remote, ['for-each-ref', '--format=%(refname)', 'refs/notes/'])).toBe('');
                expect(f.warnings).not.toHaveBeenCalled();
            } finally {
                f.cleanup();
            }
        });

        it.each(['divergent', 'unreadable'])(
            'publishes only the exact source and leaves %s metadata untouched',
            (state) => {
                const f = notesFixture();
                try {
                    f.seed();
                    const remoteSha = f.note(f.peer, f.headSha, 'remote authorship note');
                    fixtureGit(f.peer, ['push', f.remote, 'refs/notes/ai:refs/notes/ai']);
                    let localSha = f.note(f.primary, f.headSha, 'local authorship note');
                    if (state === 'unreadable') {
                        localSha = fixtureGit(f.primary, ['hash-object', '-w', 'lane.txt']);
                        fixtureGit(f.primary, ['update-ref', 'refs/notes/ai', localSha]);
                    }
                    const commands = join(f.root, 'git-commands.jsonl');
                    const git = join(f.root, 'source-only-git');
                    writeFileSync(
                        git,
                        `#!/usr/bin/env node\nconst fs=require('node:fs');\nconst {spawnSync}=require('node:child_process');\nconst args=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(commands)},JSON.stringify(args)+'\\n');\nif(args.some(arg=>arg.includes('refs/notes/')||arg.includes('ai-notes'))) { console.error('metadata unavailable'); process.exit(23); }\nconst result=spawnSync(${JSON.stringify(f.systemGit)},args,{env:process.env,stdio:'inherit'});\nprocess.exit(result.status??1);\n`
                    );
                    chmodSync(git, 0o700);
                    f.push(git);
                    const invocations = readFileSync(commands, 'utf8')
                        .trim()
                        .split('\n')
                        .map((line) => parseGitInvocation(line));
                    const pushes = invocations.filter((args) => args.includes('push'));
                    expect(pushes).toHaveLength(1);
                    expect(pushes[0]).toEqual(
                        expect.arrayContaining(['push', '--no-verify', `${f.headSha}:refs/heads/agent/12/notes-proof`])
                    );
                    expect(fixtureGit(f.remote, ['rev-parse', 'refs/heads/agent/12/notes-proof'])).toBe(f.headSha);
                    expect(fixtureGit(f.remote, ['rev-parse', 'refs/notes/ai'])).toBe(remoteSha);
                    expect(fixtureGit(f.primary, ['rev-parse', 'refs/notes/ai'])).toBe(localSha);
                    expect(fixtureGit(f.primary, ['for-each-ref', '--format=%(refname)', 'refs/agents/'])).toBe('');
                    expect(f.warnings).not.toHaveBeenCalled();
                } finally {
                    f.cleanup();
                }
            }
        );

        it('refuses a non-fast-forward source push without replacing the remote branch', () => {
            const f = notesFixture();
            try {
                writeFileSync(join(f.peer, 'peer-only.txt'), 'peer-only\n');
                fixtureGit(f.peer, ['add', 'peer-only.txt']);
                fixtureGit(f.peer, ['commit', '--no-gpg-sign', '-m', 'test: advance remote source']);
                const peerHead = fixtureGit(f.peer, ['rev-parse', 'HEAD']);
                fixtureGit(f.peer, ['push', f.remote, `${peerHead}:refs/heads/agent/12/notes-proof`]);

                expect(() => f.push()).toThrow(/non-fast-forward|fetch first/);
                expect(fixtureGit(f.remote, ['rev-parse', 'refs/heads/agent/12/notes-proof'])).toBe(peerHead);
                expect(f.warnings).not.toHaveBeenCalled();
            } finally {
                f.cleanup();
            }
        });

        it('fails a rejected required source push', () => {
            const f = notesFixture();
            try {
                const localSha = f.note(f.primary, f.headSha, 'local authorship note');
                const hook = join(f.remote, 'hooks/pre-receive');
                writeFileSync(hook, '#!/bin/sh\necho source-rejected >&2\nexit 1\n');
                chmodSync(hook, 0o700);
                expect(() => f.push()).toThrow(/source-rejected/);
                expect(fixtureGit(f.remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/agent/'])).toBe('');
                expect(fixtureGit(f.primary, ['rev-parse', 'refs/notes/ai'])).toBe(localSha);
                expect(f.warnings).not.toHaveBeenCalled();
            } finally {
                f.cleanup();
            }
        });
    });

    it('pushes without force, opens one PR, and prints the number', () => {
        const { port, calls, logs } = fakePort();

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls.some((call) => call.includes('--force'))).toBe(false);
        expect(calls.some((call) => call.includes('merge --auto'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(true);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
        expect(logs.at(-1)).toBe('88');
    });

    it('updates an existing open pull request instead of opening a second', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(publishLane(12, port)).toBe(41);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
        expect(calls).toContain('edit:41');
    });

    it('reports a conflicted head and its locally merged path, and still publishes', () => {
        // The defect this pins: a conflicted head gets no merge ref, so no `pull_request` run starts
        // and the required Gate check can never appear. The publish has already succeeded, so the
        // report must name the pull request, the head, why Gate cannot appear, and the path a real
        // trial merge conflicts on — without refusing and without touching the pull request.
        const head = '1'.repeat(40);
        const base = '2'.repeat(40);
        const { port, calls, logs } = fakePort({
            headSha: head,
            baseSha: base,
            mergeability: 'conflicting',
            conflictingPaths: ['src/modules/audio/engine.ts'],
        });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        const report = logs.join('\n');
        expect(report).toContain('pull request #88');
        expect(report).toContain(head);
        expect(report).toContain(base);
        expect(report).toContain('required Gate check cannot appear');
        expect(report).toContain('src/modules/audio/engine.ts');
        expect(calls).toContain(`conflicts:${base}:${head}`);
        expect(calls).toContain('push:agent/12/work');
        expect(calls.some((call) => call.startsWith('create:'))).toBe(true);
        expect(logs.at(-1)).toBe('88');
    });

    it('stays quiet about a mergeable head', () => {
        const { port, calls, logs } = fakePort({ mergeability: 'mergeable' });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('mergeability:88');
        expect(calls.some((call) => call.startsWith('conflicts:'))).toBe(false);
        // The uncertainty report also avoids the word `conflict`, so quiet must be observed against
        // every report this check can emit: any line mentioning mergeability is a report.
        expect(logs.some((line) => line.includes('mergeability'))).toBe(false);
        expect(logs.some((line) => line.includes('conflict'))).toBe(false);
        expect(logs.at(-1)).toBe('88');
    });

    it('reports an unknown mergeability as uncertainty, never as a conflict', () => {
        const { port, calls, logs } = fakePort({ mergeability: 'unknown' });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('mergeability:88');
        expect(logs.some((line) => line.includes('not yet known'))).toBe(true);
        expect(logs.some((line) => line.includes('conflict'))).toBe(false);
        expect(calls.some((call) => call.startsWith('conflicts:'))).toBe(false);
    });

    it('refuses to open a pull request without explicit test instructions', () => {
        const { port, calls } = fakePort();

        expect(() => publishLane(12, port)).toThrow(/requires --test <instructions>/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses to open a pull request without an explicit summary', () => {
        const { port, calls } = fakePort();

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS)).toThrow(/requires --summary <text>/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses a dirty lane instead of committing it under an earlier commit subject', () => {
        const { port, calls } = fakePort({ dirty: true });

        expect(() => publishLane(12, port)).toThrow(
            /agent\/12\/work has uncommitted changes: commit them yourself with a conventional subject/
        );
        expect(calls).not.toContain('fetch');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('publishes a clean lane', () => {
        const { port, calls } = fakePort({ dirty: false });

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(calls).toContain('push:agent/12/work');
    });

    it('pushes the exact permission-classified head and refuses a changed HEAD', () => {
        const classifiedHead = 'a'.repeat(40);
        const authorization = {
            lanePath: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
            headSha: classifiedHead,
            baseSha: 'base',
            permissionClass: 'ordinary' as const,
        };
        const accepted = fakePort({ headSha: classifiedHead });

        publishLane(12, accepted.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization);
        expect(accepted.calls).toContain(`pushHead:${classifiedHead}`);

        const changed = fakePort({ headSha: 'b'.repeat(40) });
        expect(() =>
            publishLane(12, changed.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization)
        ).toThrow(/HEAD changed after its permission-scoped token was minted/);
        expect(changed.calls.some((call) => call.startsWith('push:'))).toBe(false);
    });

    it('refuses when origin/main changes after permission classification', () => {
        const authorization = {
            lanePath: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
            headSha: 'a'.repeat(40),
            baseSha: 'b'.repeat(40),
            permissionClass: 'ordinary' as const,
        };
        const { port, calls } = fakePort({ headSha: authorization.headSha, baseSha: 'c'.repeat(40) });

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization)).toThrow(
            /GitHub main moved during authorization/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:') || call.startsWith('edit:'))).toBe(false);
    });

    it('publishes a lane that is behind origin/main when it still has lane commits to publish', () => {
        const { port, calls } = fakePort({ dirty: false, ahead: 1, behind: 1, existing: 41 });

        expect(publishLane(12, port)).toBe(41);

        expect(calls).toContain('push:agent/12/work');
        expect(calls).toContain('edit:41');
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('reports existing main-target size growth before pushing the update', () => {
        const previousHead = 'a'.repeat(40);
        const proposedHead = 'b'.repeat(40);
        const fixture = fakePort({
            existing: 41,
            existingBaseRefName: 'main',
            existingHeadRefOid: previousHead,
            headSha: proposedHead,
            remoteRead: { kind: 'present', sha: previousHead },
        });
        fixture.port.reportUpdatingSize = (_lane, base, oldHead, newHead) => {
            fixture.calls.push(`size:${base}:${oldHead}:${newHead}`);
        };

        publishLane(12, fixture.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        const size = fixture.calls.findIndex((call) => call.startsWith('size:'));
        const push = fixture.calls.findIndex((call) => call.startsWith('push:'));
        expect(size).toBeGreaterThanOrEqual(0);
        expect(size).toBeLessThan(push);
    });

    it.each([
        {
            name: 'unchanged head',
            remoteRead: { kind: 'present' as const, sha: 'a'.repeat(40) },
            headSha: 'a'.repeat(40),
        },
        {
            name: 'remote mismatch',
            remoteRead: { kind: 'present' as const, sha: 'c'.repeat(40) },
            headSha: 'b'.repeat(40),
        },
        { name: 'absent remote', remoteRead: { kind: 'absent' as const }, headSha: 'b'.repeat(40) },
    ])('does not warn for existing size growth for $name', ({ remoteRead, headSha }) => {
        const fixture = fakePort({
            existing: 41,
            existingBaseRefName: 'main',
            existingHeadRefOid: 'a'.repeat(40),
            headSha,
            remoteRead,
        });
        fixture.port.reportUpdatingSize = () => fixture.calls.push('size');

        if (remoteRead.kind === 'absent') {
            expect(() => publishLane(12, fixture.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                'remote heads listing did not carry the branch'
            );
            expect(fixture.calls.some((call) => call.startsWith('push:'))).toBe(false);
            return;
        }
        publishLane(12, fixture.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(fixture.calls).not.toContain('size');
        expect(fixture.calls).toContain('push:agent/12/work');
    });

    it('excludes non-main existing targets from the size advisory', () => {
        const fixture = fakePort({
            existing: 41,
            existingBaseRefName: 'release',
            existingHeadRefOid: 'a'.repeat(40),
            headSha: 'b'.repeat(40),
            remoteRead: { kind: 'present', sha: 'a'.repeat(40) },
        });
        fixture.port.reportUpdatingSize = () => fixture.calls.push('size');

        publishLane(12, fixture.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(fixture.calls).not.toContain('size');
    });

    it('names the resolved lane before it pushes or opens a pull request', () => {
        const { port, calls } = fakePort();

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        const receipt = calls.indexOf(`log:publishing ${ISSUE_LANE} on agent/12/work`);
        expect(receipt).toBeGreaterThanOrEqual(0);
        expect(receipt).toBeLessThan(calls.findIndex((call) => call.startsWith('push:')));
        expect(receipt).toBeLessThan(calls.findIndex((call) => call.startsWith('create:')));
    });
});
