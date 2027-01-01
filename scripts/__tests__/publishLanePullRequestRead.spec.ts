import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createGhSession, githubChildEnv, type GhSession } from '../githubAppIdentity.ts';
import {
    existingOpenPullRequestArgs,
    matchingOpenPullRequest,
    parsePublishLaneArgs,
    pullRequestMergeabilityArgs,
    shellPort,
    updatePullRequestArgs,
    type OpenPullRequestRow,
    type PublishLanePort,
    type RemoteBranchRead,
} from '../publishLane.ts';

function isGhLogEntry(value: unknown): value is { token: string; args: string[] } {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    if (!('token' in value) || typeof value.token !== 'string') {
        return false;
    }
    return 'args' in value && Array.isArray(value.args) && value.args.every((arg) => typeof arg === 'string');
}

describe('lane publish', () => {
    /** A fake `gh` that only logs its token and argv per call; its cases need no stdout. */
    function realGhHarness(root: string): {
        ghPath: string;
        readEntries: () => { token: string; args: string[] }[];
    } {
        const log = join(root, 'gh.log');
        const ghPath = join(root, 'gh');
        writeFileSync(
            ghPath,
            '#!/usr/bin/env node\n' +
                "import { appendFileSync } from 'node:fs';\n" +
                'const args = process.argv.slice(2);\n' +
                `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');\n`
        );
        chmodSync(ghPath, 0o700);
        return {
            ghPath,
            readEntries: () =>
                readFileSync(log, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => {
                        const entry: unknown = JSON.parse(line);
                        if (!isGhLogEntry(entry)) {
                            throw new Error(`gh log entry is not a token-bearing call: ${line}`);
                        }
                        return entry;
                    }),
        };
    }

    /**
     * The read itself must not conflate "no ref for the branch" with "could not read the remote":
     * a fake port can only hand `publishLane` a pre-classified answer, so the classification of the
     * raw `ls-remote --heads` output is pinned here against the real port, with a git shim answering
     * the listing. The empty case is the guard the regression mutates.
     */
    describe('remote-tip read', () => {
        const REMOTE_HEAD_CASES: Array<[string, string, RemoteBranchRead]> = [
            ['an entirely empty listing', '', { kind: 'unreadable' }],
            ['a listing that lacks the branch', `${'f'.repeat(40)}\trefs/heads/main\n`, { kind: 'absent' }],
            [
                'a listing that names the branch',
                `${'a'.repeat(40)}\trefs/heads/agent/12/work\n`,
                { kind: 'present', sha: 'a'.repeat(40) },
            ],
        ];

        function remoteReadPort(output: string): { port: PublishLanePort; root: string } {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-lsremote-'));
            const configDir = join(root, 'config');
            mkdirSync(configDir, { recursive: true });
            const gitShim = join(root, 'git');
            writeFileSync(
                gitShim,
                '#!/usr/bin/env node\n' +
                    'const args = process.argv.slice(2);\n' +
                    "if (args.includes('ls-remote')) { process.stdout.write(process.env.TEST_LS_REMOTE_OUTPUT ?? ''); process.exit(0); }\n" +
                    `if (args.includes('--git-path')) { process.stdout.write(${JSON.stringify(join(root, 'objects'))}); process.exit(0); }\n` +
                    "if (args.includes('--show-object-format')) { process.stdout.write('sha1'); process.exit(0); }\n" +
                    "if (args.includes('for-each-ref')) { process.exit(0); }\n" +
                    "console.error('unexpected git ' + args.join(' ')); process.exit(1);\n"
            );
            chmodSync(gitShim, 0o700);
            const session: GhSession = {
                configDir,
                env: githubChildEnv('ghs_fixture', configDir, {
                    PATH: process.env.PATH,
                    TEST_LS_REMOTE_OUTPUT: output,
                }),
                dispose: () => {},
            };
            return { port: shellPort(session, root, root, { git: gitShim, gh: 'gh' }), root };
        }

        it.each(REMOTE_HEAD_CASES)('reads %s', (_case, output, expected) => {
            const { port, root } = remoteReadPort(output);
            try {
                expect(port.remoteBranchSha('agent/12/work')).toEqual(expected);
            } finally {
                rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        });
    });

    it('requests headRefName, isCrossRepository, the title, and the body the update path must preserve', () => {
        expect(existingOpenPullRequestArgs('agent/12/work')).toEqual([
            'pr',
            'list',
            '--repo',
            'jcosta33/sourdaw',
            '--head',
            'agent/12/work',
            '--state',
            'open',
            '--json',
            'number,headRefName,isCrossRepository,title,body,baseRefName,headRefOid',
        ]);
        expect(existingOpenPullRequestArgs('agent/12/work').join(' ')).not.toContain('jcosta33:agent');
    });

    it('edits an existing pull request body without sending a title', () => {
        expect(updatePullRequestArgs(41, 'body text')).toEqual([
            'pr',
            'edit',
            '41',
            '--repo',
            'jcosta33/sourdaw',
            '--body',
            'body text',
        ]);
        expect(updatePullRequestArgs(41, 'body text')).not.toContain('--title');
    });

    it('sends an explicit title with the native body edit', () => {
        expect(updatePullRequestArgs(41, 'body text', 'fix(foo): correct title')).toEqual([
            'pr',
            'edit',
            '41',
            '--repo',
            'jcosta33/sourdaw',
            '--body',
            'body text',
            '--title',
            'fix(foo): correct title',
        ]);
    });

    it('carries an explicit correction to the title edit under the author session', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-title-edit-'));
        const app = createGhSession('app-title-edit-marker', { PATH: process.env.PATH });
        try {
            const { ghPath, readEntries } = realGhHarness(root);
            const port = shellPort(app, root, root, { git: 'git', gh: ghPath });

            port.updatePullRequest(41, { body: 'body text', title: 'fix(foo): correct title' });
            port.updatePullRequest(41, { body: 'preserved title' });

            expect(readEntries()).toEqual([
                {
                    token: 'app-title-edit-marker',
                    args: [
                        'pr',
                        'edit',
                        '41',
                        '--repo',
                        'jcosta33/sourdaw',
                        '--body',
                        'body text',
                        '--title',
                        'fix(foo): correct title',
                    ],
                },
                {
                    token: 'app-title-edit-marker',
                    args: ['pr', 'edit', '41', '--repo', 'jcosta33/sourdaw', '--body', 'preserved title'],
                },
            ]);
        } finally {
            app.dispose();
            rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('parses one explicit conventional title and refuses missing, duplicate or invalid titles', () => {
        expect(parsePublishLaneArgs(['12', '--title', 'fix(foo): correct title'])).toEqual({
            issue: 12,
            title: 'fix(foo): correct title',
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--title'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--title', 'fix(foo): first', '--title', 'fix(foo): second'])).toThrow(
            /usage/
        );
        expect(() => parsePublishLaneArgs(['12', '--title', 'WIP'])).toThrow(/pull-request title is not conventional/);
    });

    it('reads live mergeability from the pull request with only the field it needs', () => {
        expect(pullRequestMergeabilityArgs(88)).toEqual([
            'pr',
            'view',
            '88',
            '--repo',
            'jcosta33/sourdaw',
            '--json',
            'mergeable',
        ]);
    });

    describe('matchingOpenPullRequest', () => {
        function row(overrides: Partial<OpenPullRequestRow> = {}): OpenPullRequestRow {
            return {
                number: 41,
                headRefName: 'agent/12/work',
                isCrossRepository: false,
                title: 'feat(vcs): add identities',
                body: '### 📌 Related issues & additional notes\nCloses #12',
                ...overrides,
            };
        }

        it('accepts an exact same-repo head match, and carries its title and body forward', () => {
            expect(matchingOpenPullRequest([row()], 'agent/12/work')).toEqual({
                number: 41,
                headRefName: 'agent/12/work',
                isCrossRepository: false,
                title: 'feat(vcs): add identities',
                body: '### 📌 Related issues & additional notes\nCloses #12',
            });
        });

        it('rejects a longer branch name that merely starts with the queried one', () => {
            // Neither `--head` nor `gh`'s matching is documented as exact vs. prefix; the gate must
            // not depend on that. A pull request open on `agent/12/work-extra` must never authorize
            // a push targeting `agent/12/work`.
            expect(
                matchingOpenPullRequest([row({ headRefName: 'agent/12/work-extra' })], 'agent/12/work')
            ).toBeUndefined();
        });

        it('rejects a cross-repository pull request with the identical head name', () => {
            // `--repo` scopes the base repository, not the head repository, so a fork can open a
            // pull request whose head branch happens to share the exact same name.
            expect(matchingOpenPullRequest([row({ isCrossRepository: true })], 'agent/12/work')).toBeUndefined();
        });

        it('still refuses more than one matching open pull request', () => {
            expect(() => matchingOpenPullRequest([row(), row({ number: 42 })], 'agent/12/work')).toThrow(
                /agent\/12\/work has more than one open pull request/
            );
        });
    });
});
