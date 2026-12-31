import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    createGhSession,
    githubAuthorizationGitEnv,
    type GhSession,
} from '../githubAppIdentity.ts';
import { composePublishBody } from '../prContract.ts';
import {
    PRODUCT_SCOPE_PREFIXES,
    isProductScopeChange,
    publishLane,
    shellPort,
    type PublishLanePort,
} from '../publishLane.ts';
import { changedReviewPaths } from '../reviewDiffSummary.ts';

import {
    DEFAULT_SUMMARY,
    HERMETIC_GIT_CONFIG,
    TEST_INSTRUCTIONS,
    fakePort,
    fixtureGit,
    fixtureGitEnv,
} from './helpers/publishLaneFixtures.ts';

describe('lane publish', () => {
    /**
     * The regression this pins is a real merge commit, so it is measured against real git history:
     * a fake port can only prove which port member `publishLane` calls, never what the git command
     * behind it answers. The merge subject is the one that reached `main` through pull request
     * #2281, and the `main` commit is dated after the lane commit so a walk that leaves the
     * `origin/main..HEAD` range picks it up.
     */
    it('takes the subject from the newest lane commit, never a merge or an origin/main commit', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-subject-'));
        const session: GhSession = { configDir: '/tmp/sourdaw-gh', env: {}, dispose: () => undefined };
        const git = (args: string[], date = '2026-01-01T00:00:00') =>
            execFileSync('git', args, {
                cwd: repository,
                encoding: 'utf8',
                env: fixtureGitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
            }).trim();
        const commit = (file: string, message: string, date: string) => {
            writeFileSync(join(repository, file), `${message}\n`);
            git(['add', '-A'], date);
            git(['commit', '--no-gpg-sign', '-m', message], date);
        };
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            commit('base.txt', 'chore(fixture): base', '2026-01-01T00:00:00');
            const base = git(['rev-parse', 'HEAD']);
            git(['checkout', '-b', 'agent/12/work']);
            commit('lane.txt', 'feat(issue): add milestone and project support', '2026-01-01T00:01:00');
            git(['checkout', 'main']);
            commit('main.txt', 'docs(main): a commit the lane merely merged in', '2026-01-01T00:05:00');
            git(['update-ref', 'refs/remotes/origin/main', git(['rev-parse', 'main'])]);
            git(['checkout', 'agent/12/work']);
            const mergeSubject = 'chore(build): merge main into the tracker metadata lane';
            git(['merge', '--no-ff', '--no-gpg-sign', 'main', '-m', mergeSubject], '2026-01-01T00:10:00');

            expect(git(['log', '-1', '--format=%s'])).toBe(mergeSubject);
            expect(
                shellPort(session, repository).laneSubject(repository, git(['rev-parse', 'origin/main']), 'HEAD', [])
            ).toBe('feat(issue): add milestone and project support');

            git(['checkout', '-b', 'agent/13/merge-only', base]);
            git(['merge', '--no-ff', '--no-gpg-sign', 'main', '-m', mergeSubject], '2026-01-01T00:11:00');
            expect(git(['rev-list', '--count', 'origin/main..HEAD'])).toBe('1');
            expect(
                shellPort(session, repository).laneSubject(repository, git(['rev-parse', 'origin/main']), 'HEAD', [])
            ).toBeUndefined();
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('creates a landed stack child title from its own commit despite a later-dated inherited parent repair', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-stacked-lane-subject-'));
        const session: GhSession = { configDir: '/tmp/sourdaw-gh', env: {}, dispose: () => undefined };
        const git = (args: string[], date = '2026-01-01T00:00:00') =>
            execFileSync('git', args, {
                cwd: repository,
                encoding: 'utf8',
                env: fixtureGitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
            }).trim();
        const commit = (file: string, message: string, date: string) => {
            writeFileSync(join(repository, file), `${message}\n`);
            git(['add', file], date);
            git(['commit', '--no-gpg-sign', '-m', message], date);
        };
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            commit('base.txt', 'chore(fixture): base', '2026-01-01T00:00:00');
            git(['checkout', '-b', 'parent']);
            commit('parent.txt', 'fix(parent): initial work', '2026-01-01T00:01:00');
            git(['checkout', '-b', 'child']);
            commit('child.txt', 'fix(child): serialize review publication', '2026-01-01T00:02:00');
            git(['checkout', 'parent']);
            commit('repair.txt', 'fix(parent): later review repair', '2026-01-01T00:05:00');
            const parentHead = git(['rev-parse', 'HEAD']);
            git(['checkout', 'main']);
            git(['merge', '--squash', 'parent']);
            git(['commit', '--no-gpg-sign', '-m', 'fix(parent): landed parent'], '2026-01-01T00:06:00');
            const main = git(['rev-parse', 'HEAD']);
            git(['checkout', 'child']);
            git(['merge', '--no-ff', '--no-gpg-sign', 'parent', '-m', 'chore: sync parent'], '2026-01-01T00:07:00');
            git(['merge', '--no-ff', '--no-gpg-sign', 'main', '-m', 'chore: sync landed main'], '2026-01-01T00:08:00');
            const head = git(['rev-parse', 'HEAD']);
            expect(git(['log', '-1', '--format=%s', '--no-merges', `${main}..${head}`])).toBe(
                'fix(parent): later review repair'
            );

            const { port } = fakePort({ baseSha: main, headSha: head });
            port.laneSubject = (_lane, base, currentHead, excluded) =>
                shellPort(session, repository).laneSubject(repository, base, currentHead, excluded);
            port.stackBase = () => ({
                branch: 'main',
                head: main,
                parentNumber: 11,
                parentState: 'MERGED',
                parentHead,
            });
            let createdTitle: string | undefined;
            port.createPullRequest = (input) => {
                createdTitle = input.title;
                return 88;
            };
            port.existingOpenPullRequest = () => {
                const title = createdTitle;
                if (title === undefined) {
                    return undefined;
                }
                return {
                    number: 88,
                    title,
                    body: '',
                    baseRefName: 'main',
                    headRefOid: head,
                };
            };

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(createdTitle).toBe('fix(child): serialize review publication');
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The conflict report must name paths a real merge actually conflicts on, so this measures the
     * port's own `git merge-tree` against real history: a fake can prove only that the report prints
     * what it is handed, never that the hand-off is a trial merge rather than a guess or a list.
     */
    it('derives conflicting paths from a real trial merge in the lane', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-trial-merge-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        const write = (file: string, content: string) => writeFileSync(join(repository, file), content);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            write('conflicted.txt', 'base\n');
            write('untouched.txt', 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);

            git(['checkout', '-b', 'agent/12/work']);
            write('conflicted.txt', 'lane\n');
            write('lane-only.txt', 'lane\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(fixture): lane change']);
            const head = git(['rev-parse', 'HEAD']);

            git(['checkout', 'main']);
            write('conflicted.txt', 'main\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'fix(fixture): main change']);
            const base = git(['rev-parse', 'HEAD']);

            const port = shellPort(session, repository);
            expect(port.conflictingPaths(repository, base, head)).toEqual(['conflicted.txt']);
            // A clean trial merge names nothing, so the report can never invent a path from it.
            expect(port.conflictingPaths(repository, base, base)).toEqual([]);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The classification the `--test` gate consumes must come from the repository, not a guess, so
     * this measures the port's own numstat read against a real commit: a fake can prove only which
     * port member is called, never that a `src/modules/` change classifies as product scope.
     */
    it('classifies a real lane commit touching src/modules as product scope', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-changed-paths-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            const moduleFile = join(PRODUCT_SCOPE_PREFIXES[0], 'engine.ts');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), 'export const engine = 1;\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(audio): fixture product change']);

            const paths = shellPort(session, repository).changedPaths(repository, base, 'HEAD');

            expect(paths).toContainEqual({
                path: moduleFile,
                group: 'handwritten',
                added: 1,
                deleted: 0,
                binary: false,
            });
            expect(isProductScopeChange(paths)).toBe(true);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The defect #4743 closes, measured against a real rename commit: a numstat rename record
     * carries the source beside the destination, and the port must hand both to the gate. Moving a
     * product file out of src/components/ fires the gate exactly as deleting it would, even though
     * the destination src/app/ is not a product tree — keeping only the destination hid the source
     * and let a command-only --test through.
     */
    it('classifies a real rename out of a product tree as product scope through its source path', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-renamed-paths-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            // The 40-line product file sits at the base commit, so the rename source exists in the
            // gate's base tree and detection can pair it with the moved destination (#4743).
            const meterLines = Array.from({ length: 40 }, (_, line) => `const line${line} = ${line};`);
            const moduleFile = join('src/components', 'Meter.tsx');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), `${meterLines.join('\n')}\n`);
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            const movedFile = 'src/app/Meter.tsx';
            mkdirSync(join(repository, dirname(movedFile)), { recursive: true });
            git(['mv', moduleFile, movedFile]);
            writeFileSync(join(repository, movedFile), `${meterLines.join('\n')}\nexport const meter = 1;\n`);
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'refactor(meter): move the meter out of components']);

            const paths = shellPort(session, repository).changedPaths(repository, base, 'HEAD');

            expect(paths).toEqual([
                {
                    path: movedFile,
                    group: 'handwritten',
                    added: 1,
                    deleted: 0,
                    binary: false,
                    previous: { path: moduleFile, group: 'handwritten' },
                },
            ]);
            expect(isProductScopeChange(paths)).toBe(true);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The lane-root half of the classification, unpinnable while both real-git fixtures share one
     * root: the gate must read the LANE's .gitattributes, like reportDiff, so a lane that marks its
     * own product-tree file linguist-generated keeps the gate silent even when an alternative root
     * (the primary checkout, say) without that marking would classify the same numstat handwritten.
     */
    it('classifies generated markings from the lane root, not an alternative root', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-lane-attributes-'));
        const alternativeRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-alt-attributes-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            const moduleFile = join(PRODUCT_SCOPE_PREFIXES[0], 'generated.ts');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), 'export const generated = 1;\n');
            writeFileSync(join(repository, '.gitattributes'), `${moduleFile} linguist-generated=true\n`);
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(audio): fixture generated product change']);

            const lanePaths = shellPort(session, repository).changedPaths(repository, base, 'HEAD');
            expect(lanePaths).toContainEqual({
                path: moduleFile,
                group: 'generated',
                added: 1,
                deleted: 0,
                binary: false,
            });
            expect(isProductScopeChange(lanePaths)).toBe(false);

            const alternativePaths = changedReviewPaths(
                alternativeRoot,
                Buffer.from(git(['diff', '--numstat', '-z', `${base}...HEAD`]))
            );
            expect(alternativePaths).toContainEqual({
                path: moduleFile,
                group: 'handwritten',
                added: 1,
                deleted: 0,
                binary: false,
            });
            expect(isProductScopeChange(alternativePaths)).toBe(true);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            rmSync(alternativeRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The two-dot mutation this pins: diffing against main's moving tip instead of the merge base
     * answers the extra src/modules deletion entry main's advance produced — which the toEqual
     * below catches, and which would fabricate product scope — instead of the lane's own scripts
     * change. The merge-base range must see exactly that change and, because a scripts path is
     * never product scope, must classify the lane as not firing the gate, whatever product paths
     * unrelated main movement carries. The port carries a distinct primary root whose
     * .gitattributes marks the lane's own file generated, so substituting the primary root for the
     * lane in the classification reddens the handwritten expectation instead of passing vacuously.
     */
    it('classifies a scripts-only lane by its merge base, never by advanced main', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-changed-range-'));
        const primary = mkdtempSync(join(tmpdir(), 'sourdaw-publish-changed-primary-'));
        writeFileSync(join(primary, '.gitattributes'), 'scripts/fixture.ts linguist-generated=true\n');
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            git(['checkout', '-b', 'agent/12/scripts']);
            mkdirSync(join(repository, 'scripts'), { recursive: true });
            writeFileSync(join(repository, 'scripts', 'fixture.ts'), 'export const fixture = 1;\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(scripts): fixture lane change']);
            const laneHead = git(['rev-parse', 'HEAD']);

            git(['checkout', 'main']);
            const moduleFile = join(PRODUCT_SCOPE_PREFIXES[0], 'foo.ts');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), 'export const foo = 1;\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(audio): unrelated main movement']);
            const mainTip = git(['rev-parse', 'HEAD']);

            const paths = shellPort(session, repository, primary).changedPaths(repository, mainTip, laneHead);

            // The merge-base view is the lane's own change alone, so the product path main gained
            // never reaches the classification — a two-dot revert answers two records here, the
            // scripts/fixture.ts addition and that same src/modules deletion entry, and the toEqual
            // catches both. The lane's own root has no .gitattributes, so the entry stays
            // handwritten: a primary-root substitution would answer generated.
            expect(paths).toEqual([
                { path: 'scripts/fixture.ts', group: 'handwritten', added: 1, deleted: 0, binary: false },
            ]);
            expect(isProductScopeChange(paths)).toBe(false);
            expect(git(['merge-base', mainTip, laneHead])).toBe(base);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            rmSync(primary, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });
});

describe('existing pull-request size advice', () => {
    it.each([
        { scenario: 'growth', advice: ['PR size warning: existing PR grew to 1 production files, +1200/-0 lines.'] },
        { scenario: 'unchanged', advice: [] },
        { scenario: 'smaller', advice: [] },
        {
            scenario: 'binary',
            advice: ['PR size warning: existing PR grew to 2 production files, line counts incomplete.'],
        },
        { scenario: 'unavailable', advice: ['PR size advisory unavailable. Publication will continue.'] },
        { scenario: 'binary text growth', advice: ['PR size advisory unavailable. Publication will continue.'] },
        { scenario: 'missing PR head', advice: ['PR size advisory unavailable. Publication will continue.'] },
        { scenario: 'mismatched PR head', advice: ['PR size advisory unavailable. Publication will continue.'] },
        { scenario: 'different merge bases', advice: ['PR size advisory unavailable. Publication will continue.'] },
    ] as const)(
        'publishes with $scenario production evidence',
        ({ scenario, advice }) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-update-size-'));
            const primary = join(root, 'primary');
            const lane = join(root, 'lane');
            const branch = 'feat/12/size';
            const events: string[] = [];
            const session = createGhSession('fixture-update-size-session', { PATH: process.env.PATH });
            const output = vi.spyOn(console, 'log').mockImplementation((message: string) => events.push(message));
            const git = (cwd: string, args: string[]) =>
                execFileSync('git', args, {
                    cwd,
                    env: {
                        ...githubAuthorizationGitEnv(),
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        GIT_CONFIG_SYSTEM: '/dev/null',
                    },
                    encoding: 'utf8',
                }).trim();
            const source = (lines: number) =>
                Array.from({ length: lines }, (_, index) => `// authored ${index}\n`).join('');
            try {
                mkdirSync(primary);
                git(primary, ['init', '-b', 'main']);
                git(primary, ['config', 'user.name', AUTHOR_BOT_COMMIT_NAME]);
                git(primary, ['config', 'user.email', AUTHOR_BOT_COMMIT_EMAIL]);
                writeFileSync(join(primary, 'base.txt'), 'base\n');
                git(primary, ['add', '.']);
                git(primary, ['commit', '--no-gpg-sign', '-m', 'chore: size fixture base']);
                let base = git(primary, ['rev-parse', 'HEAD']);
                git(primary, ['worktree', 'add', '-b', branch, lane]);
                git(primary, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
                git(primary, ['config', `branch.${branch}.sourdaw-author-model`, 'glm-5.3']);
                writeFileSync(join(lane, 'large.ts'), source(1001));
                if (scenario === 'binary text growth') {
                    writeFileSync(join(lane, 'asset.ts'), Buffer.from([0, 1, 2]));
                }
                git(lane, ['add', '.']);
                git(lane, ['commit', '--no-gpg-sign', '-m', 'feat: existing change']);
                const previous = git(lane, ['rev-parse', 'HEAD']);
                if (scenario === 'different merge bases') {
                    writeFileSync(join(primary, 'main.ts'), source(200));
                    git(primary, ['add', '.']);
                    git(primary, ['commit', '--no-gpg-sign', '-m', 'feat: advance main']);
                    base = git(primary, ['rev-parse', 'HEAD']);
                    git(lane, ['merge', '--no-ff', '--no-gpg-sign', base, '-m', 'chore: merge main']);
                    writeFileSync(join(lane, 'new.ts'), source(100));
                } else if (scenario === 'growth' || scenario === 'binary text growth') {
                    writeFileSync(join(lane, 'large.ts'), source(1200));
                } else if (scenario === 'smaller') {
                    writeFileSync(join(lane, 'large.ts'), source(1000));
                } else if (scenario === 'binary') {
                    writeFileSync(join(lane, 'asset.ts'), Buffer.from([0, 1, 2]));
                } else {
                    writeFileSync(join(lane, 'notes.md'), 'follow-up\n');
                }
                git(lane, ['add', '.']);
                git(lane, ['commit', '--no-gpg-sign', '-m', 'feat: update change']);
                const head = git(lane, ['rev-parse', 'HEAD']);
                if (scenario === 'unavailable') {
                    writeFileSync(join(primary, '.git/info/attributes'), '* private-measurement-sentinel\n');
                }
                let pullRequestHead: string | undefined = previous;
                if (scenario === 'missing PR head') {
                    pullRequestHead = undefined;
                } else if (scenario === 'mismatched PR head') {
                    pullRequestHead = 'c'.repeat(40);
                }

                const port: PublishLanePort = {
                    ...shellPort(session, lane, primary, { git: 'git', gh: 'gh' }),
                    baseSha: () => base,
                    remoteBranchSha: () => ({ kind: 'present', sha: previous }),
                    issueExists: () => true,
                    existingOpenPullRequest: () => ({
                        number: 88,
                        title: 'feat(size): authored change',
                        body: composePublishBody(
                            12,
                            'feat(size): authored change',
                            'Explain the advisory.',
                            TEST_INSTRUCTIONS
                        ),
                        baseRefName: 'main',
                        headRefOid: pullRequestHead,
                    }),
                    push: (_lane, _branch, pushedHead) => {
                        expect(pushedHead).toBe(head);
                        events.push('push');
                    },
                    updatePullRequest: () => {
                        events.push('update');
                    },
                    readPullRequestMergeability: () => 'mergeable',
                    ensureModelLabel: () => undefined,
                    readIssueTrackerMetadata: () => ({ labels: [] }),
                    openMilestoneTitles: () => [],
                    knownLabels: () => [],
                    readPullRequestMetadata: () => ({ labels: ['glm-5.3'], fencedAuthorLabels: ['glm-5.3'] }),
                    applyPullRequestMetadata: () => undefined,
                };

                expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, 'Explain the advisory.')).toBe(88);
                expect(events.indexOf('push')).toBeGreaterThanOrEqual(0);
                expect(events.indexOf('push')).toBeLessThan(events.indexOf('update'));
                const adviceEvents = events.filter(
                    (event) =>
                        event.startsWith('PR size warning: existing PR grew') ||
                        event.startsWith('PR size advisory unavailable.')
                );
                const adviceBeforePush = events.filter(
                    (event, index) => index < events.indexOf('push') && adviceEvents.includes(event)
                );
                expect(adviceEvents).toEqual(advice);
                expect(adviceBeforePush).toEqual(advice);
                expect(events.join('\n')).not.toContain('private-measurement-sentinel');
            } finally {
                output.mockRestore();
                session.dispose();
                rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        },
        30_000
    );
});
