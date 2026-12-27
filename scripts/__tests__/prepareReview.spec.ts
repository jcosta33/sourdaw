import { execFileSync, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import * as githubAppIdentity from '../githubAppIdentity.ts';
import {
    GITHUB_HTTPS_REMOTE,
    REVIEWER_BOT_NODE_ID,
    githubAuthorizationGitEnv,
    githubChildEnv,
    spawnCapture,
    type GhSession,
} from '../githubAppIdentity.ts';
import {
    fetchLiveBaseAndHead,
    installBundleAtomically,
    isProcessAlive,
    isValidBranchRefName,
    parsePrepareReviewArgs,
    prepareReview,
    readLivePullRequestBase,
    readReviewBundleContext,
    readReviewPullRequest,
    resolveActualBaseMergeBase,
    reviewBundlePath,
    shellPort,
    sweepStaleBundleSiblings,
    type PrepareReviewPort,
    type ReviewPullRequest,
} from '../prepareReview.ts';
import { assertTrustedExecutingBlobs, trustedExecutingPaths } from '../prepareReviewEntry.ts';
import { shellPort as publicationShellPort } from '../publishReview.ts';
import { formatReviewDiffSummary, summarizeReviewDiff } from '../reviewDiffSummary.ts';
import { parseReviewDocument } from '../reviewDocumentParser.ts';
import { GENERAL_REVIEW_POLICY_MARKER, readGeneralReviewPolicy } from '../reviewPolicyMarker.ts';
import { prepareReviewDossierPublication } from '../reviewPublicationBinding.ts';
import { parseReviewRiskPlan } from '../reviewRiskPolicy.ts';
import {
    REVIEW_ROUND_FREEZE_THRESHOLD,
    reviewRoundEscalationWarning,
    reviewRoundFreezeFlag,
} from '../reviewRoundEscalation.ts';

/**
 * Fixture teardown. `rmSync` retries because the real-git case's tree can still be settling when the
 * case ends: macOS intermittently reports ENOTEMPTY for a directory it just unlinked, and an
 * unretried recursive remove then fails the case from `finally` without touching its assertions.
 */
function removeTempRoot(root: string): void {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function git(root: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function commitAll(root: string, message: string): string {
    git(root, 'add', '.');
    git(root, 'commit', '-m', message);
    return git(root, 'rev-parse', 'HEAD');
}

function plantForgedObject(root: string, oid: string, type: 'blob' | 'tree' | 'commit', content: Buffer): void {
    const object = Buffer.concat([Buffer.from(`${type} ${String(content.length)}\0`, 'latin1'), content]);
    const objectPath = join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    mkdirSync(dirname(objectPath), { recursive: true });
    rmSync(objectPath, { force: true });
    writeFileSync(objectPath, deflateSync(object));
}

function gitBytes(root: string, ...args: string[]): Buffer {
    return execFileSync('git', args, { cwd: root });
}

function pullRequest(overrides: Partial<ReviewPullRequest> = {}): ReviewPullRequest {
    const baseRefOid = overrides.baseRefOid ?? 'basesha';
    return {
        number: 42,
        title: 'feat(vcs): add identities',
        body: 'Body text',
        headRefOid: 'headsha',
        baseRefOid,
        baseRefTargetOid: overrides.baseRefTargetOid ?? baseRefOid,
        headRefName: 'agent/12/work',
        baseRefName: 'main',
        state: 'OPEN',
        ...overrides,
    };
}

function livePullRequestGraphQlResponse(
    pr: Partial<ReviewPullRequest> & {
        baseRef?: unknown;
        repositoryNameWithOwner?: string;
        errors?: unknown;
    } = {}
): string {
    const baseRefName = pr.baseRefName ?? 'main';
    const baseRefOid = pr.baseRefOid ?? 'b'.repeat(40);
    const baseRefTargetOid = pr.baseRefTargetOid ?? baseRefOid;
    let baseRef: unknown = {
        name: baseRefName,
        prefix: 'refs/heads/',
        repository: { nameWithOwner: 'jcosta33/sourdaw' },
        target: { __typename: 'Commit', oid: baseRefTargetOid },
    };
    if ('baseRef' in pr) {
        baseRef = pr.baseRef;
    }
    const pullRequest: Record<string, unknown> = {
        number: pr.number ?? 42,
        state: pr.state ?? 'OPEN',
        headRefName: pr.headRefName ?? 'agent/12/work',
        headRefOid: pr.headRefOid ?? 'a'.repeat(40),
        baseRefName,
        baseRefOid,
        baseRef,
    };
    if (pr.title !== undefined) {
        pullRequest.title = pr.title;
    }
    if (pr.body !== undefined) {
        pullRequest.body = pr.body;
    }
    const body: Record<string, unknown> = {
        data: {
            repository: {
                nameWithOwner: pr.repositoryNameWithOwner ?? 'jcosta33/sourdaw',
                pullRequest,
            },
        },
    };
    if (pr.errors !== undefined) {
        body.errors = pr.errors;
    }
    return JSON.stringify(body);
}

function fakePort(root: string) {
    const calls: string[] = [];
    const logs: string[] = [];
    const files: Record<string, string | Buffer> = {};
    const port: PrepareReviewPort = {
        primaryRoot: () => root,
        pullRequest: () => pullRequest(),
        fetchBaseAndHead: (input) => {
            calls.push(`fetch:${input.baseRefName}:${input.baseRefTargetOid}:${input.baseRefOid}:${input.headRefOid}`);
            return input.baseRefTargetOid;
        },
        mergeBase: (base, head) => {
            calls.push(`merge-base:${base}:${head}`);
            return 'mergebasesha';
        },
        diff: (base, head) => `diff ${base} ${head}\n`,
        numstat: () => Buffer.from(['4\t1\tsrc/app.ts', '2\t2\tscripts/__tests__/app.spec.ts', ''].join('\0')),
        showFile: (sha, path) => {
            calls.push(`show:${sha}:${path}`);
            if (path === 'AGENTS.md') {
                return 'base agents\n';
            }
            if (path === 'CLAUDE.md') {
                return 'base claude\n';
            }
            return `base ${path}\n`;
        },
        listDecisionFiles: (sha) => {
            calls.push(`decisions:${sha}`);
            return ['.agents/decisions/0026-ownership-by-exception.md'];
        },
        installBundle: (destination, bundle) => {
            calls.push(`install:${destination}`);
            Object.assign(files, bundle);
            installBundleAtomically(destination, bundle);
        },
        log: (message) => logs.push(message),
    };
    return { port, calls, logs, files };
}

describe('review entry with inherited Git configuration', () => {
    it('resolves its real root under inherited Git redirection', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-review-root-')));
        try {
            git(root, 'init', '-b', 'main');
            const session = { configDir: root, env: githubAuthorizationGitEnv(), dispose: () => undefined };
            vi.stubEnv('GIT_DIR', join(root, 'wrong'));
            vi.stubEnv('GIT_CONFIG_COUNT', '1');
            vi.stubEnv('GIT_CONFIG_KEY_0', 'credential.helper');
            vi.stubEnv('GIT_CONFIG_VALUE_0', '!false');
            expect(shellPort(session, root).primaryRoot()).toBe(root);
        } finally {
            vi.unstubAllEnvs();
            removeTempRoot(root);
        }
    });

    it('checks the pinned closure before reaching missing reviewer credentials', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-entry-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            const sourceRoot = join(import.meta.dirname, '..', '..');
            const sourceEntry = join(sourceRoot, 'scripts', 'prepareReviewEntry.ts');
            for (const path of trustedExecutingPaths(sourceEntry)) {
                mkdirSync(join(root, path, '..'), { recursive: true });
                writeFileSync(join(root, path), readFileSync(join(sourceRoot, path)));
            }
            commitAll(root, 'pin review entry');
            git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
            const entry = join(root, 'scripts', 'prepareReviewEntry.ts');
            const env = {
                ...githubAuthorizationGitEnv(),
                GIT_DIR: join(root, 'wrong'),
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'credential.helper',
                GIT_CONFIG_VALUE_0: '!false',
            };
            const execute = () =>
                execFileSync(process.execPath, [entry, '42'], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' });
            expect(execute).toThrow('missing reviewer credentials file');
            const pinnedScript = join(root, 'scripts', 'prepareReview.ts');
            writeFileSync(pinnedScript, `${readFileSync(pinnedScript, 'utf8')}\n// drift\n`);
            expect(execute).toThrow('scripts/prepareReview.ts does not match origin/main');
        } finally {
            removeTempRoot(root);
        }
    });
});

describe('review prepare', () => {
    it('generates a general bundle without a risk plan only when trusted policy selects it', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-general-bundle-'));
        try {
            const { port } = fakePort(root);
            port.generalReviewPolicy = (base) => base === 'mergebasesha';
            const bundle = prepareReview(42, port);
            const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
            expect(manifest.reviewPolicy).toBe('general-v1');
            expect(manifest.generated).not.toContain('risk-plan.json');
            expect(existsSync(join(bundle, 'risk-plan.json'))).toBe(false);
            expect(existsSync(join(bundle, 'diff.patch'))).toBe(true);
        } finally {
            removeTempRoot(root);
        }
    });

    it('installs the exact non-UTF8 patch bytes produced by real Git', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-bytes-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'source.txt'), 'original\n');
            const base = commitAll(root, 'base');
            writeFileSync(join(root, 'source.txt'), Buffer.from([0xff, 0xfe, 0x0a]));
            const head = commitAll(root, 'non-UTF8 source');
            const expected = execFileSync('git', ['diff', `${base}...${head}`], { cwd: root });
            const actual = shellPort(
                { configDir: root, env: githubChildEnv('fixture-token', root), dispose: () => undefined },
                root
            );
            const { port } = fakePort(root);
            port.pullRequest = () => pullRequest({ baseRefOid: base, headRefOid: head });
            port.mergeBase = actual.mergeBase;
            port.diff = actual.diff;
            port.numstat = actual.numstat;
            const destination = prepareReview(42, port);
            expect(readFileSync(join(destination, 'diff.patch'))).toEqual(expected);
            expect(readReviewBundleContext(destination)).toMatchObject({ baseSha: base, headSha: head });
            const publication = publicationShellPort(
                {
                    configDir: root,
                    env: githubChildEnv(['ghs', 'fixture'].join('_'), root),
                    dispose: () => undefined,
                },
                root,
                (command, args, options) => {
                    if (command === 'gh') {
                        return livePullRequestGraphQlResponse({
                            headRefOid: head,
                            baseRefOid: base,
                            baseRefTargetOid: base,
                        });
                    }
                    if (args.includes('fetch')) {
                        return '';
                    }
                    if (args.includes('refs/sourdaw-review-base^{commit}')) {
                        return base;
                    }
                    return spawnCapture(command, args, {
                        ...options,
                        env: options?.env ?? githubAuthorizationGitEnv(),
                    });
                }
            );
            const document = parseReviewDocument({
                event: 'APPROVE',
                format: 'compact-v1',
                body: 'Attacked non-UTF8 byte preservation and live patch binding.',
                evidence: {
                    headSha: head,
                    claims: [{ observable: 'patch bytes', verification: 'real Git fixture', observed: 'equal' }],
                },
                draws: ['byte preservation', 'overflow refusal', 'review binding'].map((stance) => ({
                    stance,
                    reviewerModel: 'gpt-6-luna',
                    tier: 'economy',
                    outcome: 'clean',
                })),
            });
            const bind = () =>
                prepareReviewDossierPublication({ number: 42, head, bundle: destination, document, port: publication });
            expect(() => bind()).not.toThrow();
            const corrupted = Buffer.from(expected);
            const invalidByte = corrupted.indexOf(0xff);
            expect(invalidByte).toBeGreaterThanOrEqual(0);
            corrupted[invalidByte] = 0xfe;
            expect(corrupted.toString('utf8')).toBe(expected.toString('utf8'));
            writeFileSync(join(destination, 'diff.patch'), corrupted);
            expect(bind).toThrow('bundle diff.patch differs from git diff');
        } finally {
            removeTempRoot(root);
        }
    });
    it('refuses to prepare a bundle from a forged blob object', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-forged-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'source.txt'), 'base\n');
            const base = commitAll(root, 'base');
            writeFileSync(join(root, 'source.txt'), 'real change\n');
            const head = commitAll(root, 'change');
            const blob = git(root, 'rev-parse', `${head}:source.txt`);
            const forged = Buffer.from('forged\n');
            const object = Buffer.concat([Buffer.from(`blob ${String(forged.length)}\0`, 'latin1'), forged]);
            const objectPath = join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
            mkdirSync(dirname(objectPath), { recursive: true });
            rmSync(objectPath, { force: true });
            writeFileSync(objectPath, deflateSync(object));
            expect(git(root, 'cat-file', 'blob', blob)).toBe('forged');
            const actual = shellPort(
                { configDir: join(root, '.gh'), env: githubChildEnv('fixture-token', root), dispose: () => undefined },
                root
            );
            const { port, calls } = fakePort(root);
            port.pullRequest = () => pullRequest({ baseRefOid: base, headRefOid: head });
            port.mergeBase = actual.mergeBase;
            port.verifyRange = actual.verifyRange;
            port.diff = actual.diff;
            port.numstat = actual.numstat;
            expect(() => prepareReview(42, port)).toThrow(/hash mismatch|hashes to/u);
            expect(calls.some((entry) => entry.startsWith('install:'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses a forged unchanged policy blob that would flip the review policy', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-forged-policy-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'AGENTS.md'), '# Review\n');
            writeFileSync(join(root, 'source.txt'), 'base\n');
            const base = commitAll(root, 'base');
            git(root, 'update-ref', 'refs/remotes/origin/main', base);
            writeFileSync(join(root, 'source.txt'), 'change\n');
            const head = commitAll(root, 'change');
            expect(readGeneralReviewPolicy(root, base, base, spawnCapture)).toBe(false);
            const agentsBlob = git(root, 'rev-parse', `${base}:AGENTS.md`);
            plantForgedObject(root, agentsBlob, 'blob', Buffer.from(`${GENERAL_REVIEW_POLICY_MARKER}\n`));
            expect(readGeneralReviewPolicy(root, base, base, spawnCapture)).toBe(true);
            const actual = shellPort(
                { configDir: join(root, '.gh'), env: githubChildEnv('fixture-token', root), dispose: () => undefined },
                root
            );
            const { port, calls } = fakePort(root);
            port.pullRequest = () => pullRequest({ baseRefOid: base, headRefOid: head });
            port.mergeBase = actual.mergeBase;
            port.verifyRange = actual.verifyRange;
            port.diff = actual.diff;
            port.numstat = actual.numstat;
            port.showFile = actual.showFile;
            port.listDecisionFiles = actual.listDecisionFiles;
            port.generalReviewPolicy = actual.generalReviewPolicy;
            expect(() => prepareReview(42, port)).toThrow(/hashes to/u);
            expect(calls.some((entry) => entry.startsWith('install:'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it.each(['CLAUDE.md', '.agents/decisions/0001-record.md'])(
        'refuses a forged unchanged contract blob read for %s',
        (contractPath) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-forged-contract-'));
            try {
                git(root, 'init', '-b', 'main');
                git(root, 'config', 'user.email', 'review-test@example.com');
                git(root, 'config', 'user.name', 'Review Test');
                writeFileSync(join(root, 'AGENTS.md'), '# Review\n');
                writeFileSync(join(root, 'CLAUDE.md'), '# Contract\n');
                mkdirSync(join(root, '.agents', 'decisions'), { recursive: true });
                writeFileSync(join(root, '.agents', 'decisions', '0001-record.md'), '# Decision\n');
                writeFileSync(join(root, 'source.txt'), 'base\n');
                const base = commitAll(root, 'base');
                git(root, 'update-ref', 'refs/remotes/origin/main', base);
                writeFileSync(join(root, 'source.txt'), 'change\n');
                const head = commitAll(root, 'change');
                const actual = shellPort(
                    {
                        configDir: join(root, '.gh'),
                        env: githubChildEnv('fixture-token', root),
                        dispose: () => undefined,
                    },
                    root
                );
                expect(() => actual.verifyRange?.(base, head)).not.toThrow();
                const blob = git(root, 'rev-parse', `${base}:${contractPath}`);
                plantForgedObject(root, blob, 'blob', Buffer.from('# forged contract bytes\n'));
                expect(() => actual.verifyRange?.(base, head)).toThrow(/hashes to/u);
            } finally {
                removeTempRoot(root);
            }
        }
    );

    it('refuses a forged commit object reachable from a review endpoint', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-forged-commit-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'source.txt'), 'base\n');
            const base = commitAll(root, 'base');
            writeFileSync(join(root, 'source.txt'), 'change\n');
            const head = commitAll(root, 'change');
            const actual = shellPort(
                { configDir: join(root, '.gh'), env: githubChildEnv('fixture-token', root), dispose: () => undefined },
                root
            );
            expect(() => actual.verifyRange?.(base, head)).not.toThrow();
            const original = gitBytes(root, 'cat-file', 'commit', head);
            plantForgedObject(root, head, 'commit', Buffer.concat([original, Buffer.from('forged\n')]));
            expect(() => actual.verifyRange?.(base, head)).toThrow(/hash mismatch|hashes to/u);
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses a forged tree object reachable from a review endpoint', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-forged-tree-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'source.txt'), 'base\n');
            const base = commitAll(root, 'base');
            writeFileSync(join(root, 'source.txt'), 'change\n');
            const head = commitAll(root, 'change');
            const actual = shellPort(
                { configDir: join(root, '.gh'), env: githubChildEnv('fixture-token', root), dispose: () => undefined },
                root
            );
            expect(() => actual.verifyRange?.(base, head)).not.toThrow();
            const baseBlob = git(root, 'rev-parse', `${base}:source.txt`);
            const headTree = git(root, 'rev-parse', `${head}^{tree}`);
            const listing = git(root, 'ls-tree', head);
            const forgedListing = listing.replace(/([0-9a-f]+)(\tsource\.txt)$/mu, `${baseBlob}$2`);
            expect(forgedListing).not.toBe(listing);
            const forgedTree = execFileSync('git', ['mktree'], {
                cwd: root,
                input: `${forgedListing}\n`,
            })
                .toString()
                .trim();
            const originalPath = join(root, '.git', 'objects', headTree.slice(0, 2), headTree.slice(2));
            mkdirSync(dirname(originalPath), { recursive: true });
            rmSync(originalPath, { force: true });
            writeFileSync(
                originalPath,
                readFileSync(join(root, '.git', 'objects', forgedTree.slice(0, 2), forgedTree.slice(2)))
            );
            expect(() => git(root, 'ls-tree', head)).toThrow(/hash mismatch/u);
            expect(() => actual.verifyRange?.(base, head)).toThrow(/hash mismatch|hashes to/u);
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses a forged non-ancestor base tip before computing its merge base', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-forged-base-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'source.txt'), 'base\n');
            const base = commitAll(root, 'base');
            git(root, 'update-ref', 'refs/remotes/origin/main', base);
            git(root, 'checkout', '-b', 'lane');
            writeFileSync(join(root, 'source.txt'), 'lane change\n');
            const head = commitAll(root, 'lane change');
            git(root, 'checkout', 'main');
            writeFileSync(join(root, 'main.txt'), 'main advance\n');
            const advanced = commitAll(root, 'main advance');
            git(root, 'update-ref', 'refs/remotes/origin/main', advanced);
            const original = gitBytes(root, 'cat-file', 'commit', advanced).toString('utf8');
            const split = original.indexOf('\n');
            expect(split).toBeGreaterThan(0);
            const forged = `${original.slice(0, split)}\nparent ${head}${original.slice(split)}`;
            expect(forged).not.toBe(original);
            plantForgedObject(root, advanced, 'commit', Buffer.from(forged));
            expect(git(root, 'merge-base', advanced, head)).toBe(head);
            const actual = shellPort(
                { configDir: join(root, '.gh'), env: githubChildEnv('fixture-token', root), dispose: () => undefined },
                root
            );
            const { port, calls } = fakePort(root);
            port.pullRequest = () => pullRequest({ baseRefOid: advanced, headRefOid: head });
            port.mergeBase = actual.mergeBase;
            port.verifyRange = actual.verifyRange;
            port.diff = actual.diff;
            port.numstat = actual.numstat;
            expect(() => prepareReview(42, port)).toThrow(/hash mismatch|hashes to/u);
            expect(calls.some((entry) => entry.startsWith('install:'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses a merge base outside the verified commit set', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-unverified-base-'));
        try {
            const { port, calls } = fakePort(root);
            port.verifyRange = () => new Set<string>(['another-commit']);
            expect(() => prepareReview(42, port)).toThrow('review merge base is not a verified commit');
            expect(calls.some((entry) => entry.startsWith('install:'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it('gives only the full shell review diff a 512 MiB capture allowance and preserves its bytes', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-capture-'));
        const diff = Buffer.from('diff --git a/file b/file\n+  exact bytes  \n');
        const numstat = '1\t0\tfile\0';
        mkdirSync(join(root, '.git'));
        mkdirSync(join(root, '.gh'));
        const baseSha = 'b'.repeat(40);
        const headSha = 'a'.repeat(40);
        const capture = vi.spyOn(githubAppIdentity, 'spawnCapture').mockImplementation((_command, args) => {
            if (args.includes('--show-object-format')) {
                return 'sha1';
            }
            if (args.includes('refs/sourdaw-review-base^{commit}')) {
                return baseSha;
            }
            if (args[0] === 'rev-parse') {
                return join(root, '.git');
            }
            if (args.includes('for-each-ref')) {
                return '';
            }
            if (args[0] === 'diff') {
                return numstat;
            }
            return 'ordinary';
        });
        const captureBytes = vi.spyOn(githubAppIdentity, 'spawnCaptureBytes').mockReturnValue(diff);
        try {
            const session: GhSession = {
                configDir: join(root, '.gh'),
                env: { ...process.env, GH_TOKEN: ['ghs', 'sentinel'].join('_') },
                dispose: () => undefined,
            };
            const port = shellPort(session, root);
            expect(port.diff('base', 'head')).toBe(diff);
            expect(captureBytes).toHaveBeenLastCalledWith(
                'git',
                [
                    'diff',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--text',
                    '--ignore-submodules=none',
                    '--no-relative',
                    'base...head',
                ],
                {
                    cwd: root,
                    env: session.env,
                    maxBufferBytes: 512 * 1024 * 1024,
                }
            );
            expect(port.numstat('base', 'head')).toEqual(Buffer.from(numstat));
            expect(capture).toHaveBeenLastCalledWith(
                'git',
                [
                    'diff',
                    '--numstat',
                    '-z',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--text',
                    '--ignore-submodules=none',
                    '--no-relative',
                    'base...head',
                ],
                { cwd: root, env: session.env, trim: false }
            );
            port.mergeBase('base', 'head');
            port.showFile('head', 'file');
            port.listDecisionFiles('head');
            expect(
                port.fetchBaseAndHead({
                    baseRefName: 'main',
                    baseRefTargetOid: baseSha,
                    baseRefOid: baseSha,
                    headRefOid: headSha,
                })
            ).toBe(baseSha);
            const fetchCall = capture.mock.calls.find(([, args]) => args.includes('fetch'));
            expect(fetchCall?.[1].slice(-7)).toEqual([
                'fetch',
                '--no-tags',
                '--no-write-fetch-head',
                GITHUB_HTTPS_REMOTE,
                'refs/heads/main:refs/sourdaw-review-base',
                baseSha,
                headSha,
            ]);
            const overrides = capture.mock.calls.filter(([, , options]) => options?.maxBufferBytes !== undefined);
            expect(overrides).toHaveLength(0);
            expect(captureBytes).toHaveBeenCalledTimes(1);
        } finally {
            capture.mockRestore();
            captureBytes.mockRestore();
            removeTempRoot(root);
        }
    });

    it('fetches SHAs via isolated transport without auto-following an annotated tag into the shared object store', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-review-no-tags-')));
        const remote = join(root, 'remote.git');
        const writer = join(root, 'writer');
        const local = join(root, 'local');
        const gitDir = join(root, '.gh');
        try {
            mkdirSync(gitDir, { recursive: true });
            git(root, 'init', '--bare', remote);
            git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
            git(root, 'clone', remote, writer);
            git(writer, 'config', 'user.email', 'review-test@example.com');
            git(writer, 'config', 'user.name', 'Review Test');
            git(writer, 'checkout', '-b', 'main');
            writeFileSync(join(writer, 'base.txt'), 'base\n');
            const baseSha = commitAll(writer, 'base');
            git(writer, 'push', '-u', 'origin', 'main');
            git(root, 'clone', remote, local);

            writeFileSync(join(writer, 'head.txt'), 'head\n');
            const headSha = commitAll(writer, 'head');
            git(writer, 'tag', '-a', 'v-head', '-m', 'annotated head');
            const tagSha = git(writer, 'rev-parse', 'refs/tags/v-head');
            git(writer, 'push', 'origin', 'main', 'refs/tags/v-head');
            expect(spawnSync('git', ['cat-file', '-e', headSha], { cwd: local }).status).not.toBe(0);
            expect(spawnSync('git', ['cat-file', '-e', tagSha], { cwd: local }).status).not.toBe(0);

            const realSpawnCapture = githubAppIdentity.spawnCapture;
            const captureSpy = vi
                .spyOn(githubAppIdentity, 'spawnCapture')
                .mockImplementation((command, args, options) => {
                    const rewritten = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                    return realSpawnCapture(command, rewritten, options);
                });
            try {
                const session: GhSession = {
                    configDir: gitDir,
                    env: githubChildEnv(['ghs', 'fixture'].join('_'), gitDir),
                    dispose: () => undefined,
                };
                const fetched = shellPort(session, local).fetchBaseAndHead({
                    baseRefName: 'main',
                    baseRefTargetOid: baseSha,
                    baseRefOid: baseSha,
                    headRefOid: headSha,
                });
                expect(fetched).toBe(headSha);
            } finally {
                captureSpy.mockRestore();
            }

            expect(spawnSync('git', ['cat-file', '-e', baseSha], { cwd: local }).status).toBe(0);
            expect(spawnSync('git', ['cat-file', '-e', headSha], { cwd: local }).status).toBe(0);
            expect(git(local, 'for-each-ref', 'refs/tags')).toBe('');
            expect(git(local, 'for-each-ref', 'refs/sourdaw-review-base')).toBe('');
            expect(spawnSync('git', ['cat-file', '-e', tagSha], { cwd: local }).status).not.toBe(0);
        } finally {
            removeTempRoot(root);
        }
    });

    it('writes a complete bundle for the current head without review.json', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port, calls, logs, files } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            expect(destination).toBe(reviewBundlePath(root, 42, 'headsha'));
            expect(logs.at(-1)).toBe(destination);
            expect(calls).toContain('merge-base:basesha:headsha');
            expect(calls).toContain('show:mergebasesha:AGENTS.md');
            expect(calls).toContain('show:mergebasesha:CLAUDE.md');
            expect(calls).toContain('decisions:mergebasesha');
            expect(calls).toContain('show:mergebasesha:.agents/decisions/0026-ownership-by-exception.md');
            expect(JSON.parse((files['manifest.json'] ?? '{}').toString())).toEqual({
                pr: 42,
                baseRefName: 'main',
                baseSha: 'mergebasesha',
                headSha: 'headsha',
                generated: [
                    'contracts/.agents/decisions/0026-ownership-by-exception.md',
                    'contracts/AGENTS.md',
                    'contracts/CLAUDE.md',
                    'diff.patch',
                    'manifest.json',
                    'pr.md',
                    'review-size.json',
                    'risk-plan.json',
                ],
            });
            expect(files).not.toHaveProperty('semantic-ci.json');
            expect(existsSync(join(destination, 'semantic-ci.json'))).toBe(false);
            expect(JSON.parse((files['review-size.json'] ?? '{}').toString())).toMatchObject({
                files: 2,
                added: 6,
                deleted: 3,
                groups: {
                    handwritten: { files: 1, added: 4, deleted: 1 },
                    tests: { files: 1, added: 2, deleted: 2 },
                },
            });
            expect(files['diff.patch']).toBe('diff mergebasesha headsha\n');
            expect(files['pr.md']).toContain('feat(vcs): add identities');
            expect(files['pr.md']).toContain('Body text');
            expect(files['contracts/AGENTS.md']).toBe('base agents\n');
            expect(files['contracts/CLAUDE.md']).toBe('base claude\n');
            expect(files['contracts/.agents/decisions/0026-ownership-by-exception.md']).toBe(
                'base .agents/decisions/0026-ownership-by-exception.md\n'
            );
            expect(files['review.json']).toBeUndefined();
            expect(existsSync(join(destination, 'review.json'))).toBe(false);
            expect(calls.some((call) => call.includes('worktree') || call.includes('agent-'))).toBe(false);
            expect(JSON.stringify(files)).not.toContain('ghs_');
            expect(JSON.stringify(files)).not.toContain('BEGIN RSA');
        } finally {
            removeTempRoot(root);
        }
    });

    it('does not invoke a legacy semantic assessment port or include its artifact', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        const legacyPort = Object.assign(port, {
            semanticCiJson: () => {
                throw new Error('legacy assessment invoked');
            },
        });
        try {
            const destination = prepareReview(42, legacyPort);
            const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'));
            expect(manifest.generated).not.toContain('semantic-ci.json');
            expect(existsSync(join(destination, 'semantic-ci.json'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it.each([
        [0, false],
        [REVIEW_ROUND_FREEZE_THRESHOLD - 1, false],
        [REVIEW_ROUND_FREEZE_THRESHOLD, true],
        [REVIEW_ROUND_FREEZE_THRESHOLD + 1, true],
    ])(
        'logs the freeze flag after %s request-changes rounds and the escalation warning once reached',
        (rounds, escalated) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
            const { port, logs } = fakePort(root);
            port.reviews = () =>
                Array.from({ length: rounds }, (_, index) => ({
                    id: index + 1,
                    state: 'CHANGES_REQUESTED',
                    commitId: 'headsha',
                    actorNodeId: REVIEWER_BOT_NODE_ID,
                    body: 'round',
                }));
            port.reviewComments = () => [];
            try {
                prepareReview(42, port);
                expect(logs).toContain(reviewRoundFreezeFlag(42, rounds));
                expect(logs.includes(reviewRoundEscalationWarning(42, rounds))).toBe(escalated);
            } finally {
                removeTempRoot(root);
            }
        }
    );

    it('pins the trusted executing closure to the entry local-import graph', () => {
        const entryFile = join(import.meta.dirname, '..', 'prepareReviewEntry.ts');
        expect(trustedExecutingPaths(entryFile)).toEqual([
            'scripts/canonicalRecord.ts',
            'scripts/evidenceSafety.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/guardFailureReceipt.ts',
            'scripts/isolatedGitTransport.ts',
            'scripts/prContract.ts',
            'scripts/prepareReview.ts',
            'scripts/prepareReviewEntry.ts',
            'scripts/reconstructReviewRounds.ts',
            'scripts/reviewBundleLocator.ts',
            'scripts/reviewDiffSummary.ts',
            'scripts/reviewDossier.ts',
            'scripts/reviewDossierBindings.ts',
            'scripts/reviewDossierChain.ts',
            'scripts/reviewDossierReassessed.ts',
            'scripts/reviewDossierViews.ts',
            'scripts/reviewGeneralDossier.ts',
            'scripts/reviewGitDiff.ts',
            'scripts/reviewPolicyMarker.ts',
            'scripts/reviewRepair.ts',
            'scripts/reviewRiskPolicy.ts',
            'scripts/reviewRoundEscalation.ts',
            'scripts/savedProjectStatePaths.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/wasm-artifacts.ts',
            'scripts/wasmToolchainPins.ts',
            'scripts/workspaceManifestFingerprint.ts',
        ]);
    });

    it('derives nested local imports as repository paths', () => {
        const sources: Record<string, string> = {
            '/repo/scripts/prepareReviewEntry.ts': "import './prepareReview.ts';",
            '/repo/scripts/prepareReview.ts': "import './nested/helper.ts';",
            '/repo/scripts/nested/helper.ts': '',
        };
        expect(trustedExecutingPaths('/repo/scripts/prepareReviewEntry.ts', (path) => sources[path] ?? '')).toEqual([
            'scripts/nested/helper.ts',
            'scripts/prepareReview.ts',
            'scripts/prepareReviewEntry.ts',
        ]);
    });

    it('refuses when an asserted path has no blob on origin/main', () => {
        const blobs = [{ path: 'scripts/prepareReviewEntry.ts', originBlob: undefined, source: 'entry' }];
        expect(() => assertTrustedExecutingBlobs(blobs)).toThrow(/no blob on origin\/main/);
    });

    it('refuses a drifted asserted module', () => {
        const blobs = [{ path: 'scripts/prepareReview.ts', originBlob: 'origin source', source: 'drifted' }];
        expect(() => assertTrustedExecutingBlobs(blobs)).toThrow(/does not match origin\/main/);
    });

    it('refuses an unlisted local import', () => {
        const source = "import './missing.ts';";
        const blobs = [{ path: 'scripts/prepareReview.ts', originBlob: source, source }];
        expect(() => assertTrustedExecutingBlobs(blobs)).toThrow(/imports unlisted local dependency/);
    });
    it('writes a risk plan for the reviewed head and records it as generated', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            const plan = parseReviewRiskPlan(JSON.parse(readFileSync(join(destination, 'risk-plan.json'), 'utf8')));

            expect(plan.format).toBe('risk-plan-v1');
            expect(plan.pr).toBe(42);
            expect(plan.headSha).toBe('headsha');
            expect(plan.baseSha).toBe('mergebasesha');
            expect(plan.riskClasses).toEqual(['small']);
            expect(plan.requiredStances).toEqual(['correctness', 'test-validity']);
            expect(JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'))).toMatchObject({
                generated: expect.arrayContaining(['risk-plan.json']),
            });
        } finally {
            removeTempRoot(root);
        }
    });

    it('binds the risk plan to the same pr, headSha, and baseSha the manifest records', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            const plan = parseReviewRiskPlan(JSON.parse(readFileSync(join(destination, 'risk-plan.json'), 'utf8')));
            const context = readReviewBundleContext(destination);

            expect({ pr: plan.pr, headSha: plan.headSha, baseSha: plan.baseSha }).toEqual({
                pr: context.pr,
                headSha: context.headSha,
                baseSha: context.baseSha,
            });
        } finally {
            removeTempRoot(root);
        }
    });

    it('leaves review-size.json byte-identical to the diff summary for the same numstat', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        const numstat = Buffer.from(['4\t1\tsrc/app.ts', '2\t2\tscripts/__tests__/app.spec.ts', ''].join('\0'));
        port.numstat = () => numstat;
        try {
            const destination = prepareReview(42, port);

            expect(readFileSync(join(destination, 'review-size.json'), 'utf8')).toBe(
                `${formatReviewDiffSummary(summarizeReviewDiff(root, numstat))}\n`
            );
        } finally {
            removeTempRoot(root);
        }
    });

    it('resolves baseSha and contracts against the merge-base between base branch and head', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port, calls, files } = fakePort(root);
        port.pullRequest = () =>
            pullRequest({
                baseRefOid: 'origin-main-tip',
                headRefOid: 'feature-head-sha',
            });
        port.mergeBase = (base, head) => {
            calls.push(`merge-base:${base}:${head}`);
            return 'common-ancestor-sha';
        };
        try {
            prepareReview(42, port);
            expect(calls).toContain('fetch:main:origin-main-tip:origin-main-tip:feature-head-sha');
            expect(calls).toContain('merge-base:origin-main-tip:feature-head-sha');
            expect(calls).toContain('show:common-ancestor-sha:AGENTS.md');
            expect(calls).toContain('show:common-ancestor-sha:CLAUDE.md');
            expect(calls).toContain('decisions:common-ancestor-sha');
            expect(calls).toContain('show:common-ancestor-sha:.agents/decisions/0026-ownership-by-exception.md');
            expect(JSON.parse((files['manifest.json'] ?? '{}').toString())).toMatchObject({
                pr: 42,
                baseSha: 'common-ancestor-sha',
                headSha: 'feature-head-sha',
            });
            expect(files['diff.patch']).toBe('diff common-ancestor-sha feature-head-sha\n');
            expect(files['contracts/AGENTS.md']).toBe('base agents\n');
            expect(files['contracts/CLAUDE.md']).toBe('base claude\n');
            expect(files['contracts/.agents/decisions/0026-ownership-by-exception.md']).toBe(
                'base .agents/decisions/0026-ownership-by-exception.md\n'
            );
        } finally {
            removeTempRoot(root);
        }
    });

    it('summarizes only the child diff from the real base/head merge-base after main advances', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-git-'));
        try {
            git(root, 'init', '-b', 'main');
            git(root, 'config', 'user.email', 'review-test@example.com');
            git(root, 'config', 'user.name', 'Review Test');
            writeFileSync(join(root, 'base.txt'), 'base\n');
            commitAll(root, 'base');

            git(root, 'switch', '-c', 'child');
            writeFileSync(join(root, 'child.ts'), 'child one\nchild two\n');
            const childHead = commitAll(root, 'child');

            git(root, 'switch', 'main');
            writeFileSync(join(root, 'main-only.ts'), 'main one\nmain two\nmain three\n');
            const advancedMain = commitAll(root, 'advance main');

            const session: GhSession = {
                configDir: join(root, '.gh'),
                env: githubChildEnv('fixture-token', join(root, '.gh')),
                dispose: () => undefined,
            };
            const actualShell = shellPort(session, root);
            const { port, files } = fakePort(root);
            port.pullRequest = () => pullRequest({ baseRefOid: advancedMain, headRefOid: childHead });
            port.mergeBase = actualShell.mergeBase;
            port.numstat = actualShell.numstat;

            prepareReview(42, port);

            expect(JSON.parse((files['review-size.json'] ?? '{}').toString())).toMatchObject({
                files: 1,
                added: 2,
                deleted: 0,
                groups: { handwritten: { files: 1, added: 2, deleted: 0 } },
            });
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves caller review files when the base tip moves but its name and merge-base stay unchanged', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            writeFileSync(join(destination, 'review.json'), 'caller review\n');
            port.pullRequest = () => pullRequest({ baseRefOid: 'new-main-tip' });

            expect(() => prepareReview(42, port)).not.toThrow();
            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller review\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves a caller-written dossier.json across a re-preparation of the same head', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            writeFileSync(join(destination, 'dossier.json'), 'caller dossier\n');
            port.pullRequest = () => pullRequest({ baseRefOid: 'new-main-tip' });

            expect(() => prepareReview(42, port)).not.toThrow();
            expect(readFileSync(join(destination, 'dossier.json'), 'utf8')).toBe('caller dossier\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses to replace a same-head bundle whose only caller document is dossier.json', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            writeFileSync(join(destination, 'dossier.json'), 'caller dossier\n');
            port.mergeBase = () => 'different-merge-base';

            expect(() => prepareReview(42, port)).toThrow('review bundle context changed');
            expect(readFileSync(join(destination, 'dossier.json'), 'utf8')).toBe('caller dossier\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves a caller-written stances.json across a re-preparation of the same head', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            writeFileSync(join(destination, 'stances.json'), 'caller stances\n');
            port.pullRequest = () => pullRequest({ baseRefOid: 'new-main-tip' });

            expect(() => prepareReview(42, port)).not.toThrow();
            expect(readFileSync(join(destination, 'stances.json'), 'utf8')).toBe('caller stances\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses to replace a same-head bundle whose only caller document is stances.json', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            writeFileSync(join(destination, 'stances.json'), 'caller stances\n');
            port.mergeBase = () => 'different-merge-base';

            expect(() => prepareReview(42, port)).toThrow('review bundle context changed');
            expect(readFileSync(join(destination, 'stances.json'), 'utf8')).toBe('caller stances\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it.each([
        ['base branch', { baseRefName: 'parent' }, 'mergebasesha'],
        ['merge-base', {}, 'different-merge-base'],
    ])('refuses to replace a populated same-head bundle when its %s changes', (_label, overrides, nextMergeBase) => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        try {
            const destination = prepareReview(42, port);
            writeFileSync(join(destination, 'review.json'), 'caller review\n');
            port.pullRequest = () => pullRequest(overrides);
            port.mergeBase = () => nextMergeBase;

            expect(() => prepareReview(42, port)).toThrow('review bundle context changed');
            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller review\n');
            expect(JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'))).toMatchObject({
                baseRefName: 'main',
                baseSha: 'mergebasesha',
            });
        } finally {
            removeTempRoot(root);
        }
    });

    it('refuses to replace a populated legacy same-head bundle that lacks base identity', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-review-'));
        const { port } = fakePort(root);
        const destination = reviewBundlePath(root, 42, 'headsha');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(
                join(destination, 'manifest.json'),
                `${JSON.stringify({ pr: 42, baseSha: 'mergebasesha', headSha: 'headsha' })}\n`
            );
            writeFileSync(join(destination, 'acceptance.json'), 'caller acceptance\n');

            expect(() => prepareReview(42, port)).toThrow('review bundle context changed');
            expect(readFileSync(join(destination, 'acceptance.json'), 'utf8')).toBe('caller acceptance\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('installs bundles with a rename so readers never see a partial directory', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), '{"pr":42}\n');
            installBundleAtomically(destination, {
                'manifest.json': '{"pr":42,"headSha":"new"}\n',
                'diff.patch': 'x\n',
            });
            expect(readFileSync(join(destination, 'manifest.json'), 'utf8')).toContain('new');
            expect(readFileSync(join(destination, 'diff.patch'), 'utf8')).toBe('x\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('parses a pull-request number', () => {
        expect(parsePrepareReviewArgs(['42'])).toEqual({ number: 42, help: false });
        expect(() => parsePrepareReviewArgs([])).toThrow(/usage/);
    });

    it('preserves a caller-written file across a re-install of the same bundle', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), '{"pr":42}\n');
            writeFileSync(join(destination, 'review.json'), '{"event":"APPROVE","body":"ok","comments":[]}\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe(
                '{"event":"APPROVE","body":"ok","comments":[]}\n'
            );
        } finally {
            removeTempRoot(root);
        }
    });

    it('replaces a generated file rather than pinning stale content from the previous install', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), '{"pr":42,"headSha":"old"}\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'manifest.json'), 'utf8')).toBe('{"pr":42,"headSha":"new"}\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves a caller-written file nested in a subdirectory when the previous generated set is known', () => {
        // Distinct from the manifest-less case below: here the previous manifest's own `generated`
        // field is present and valid, so the union rule applies and a nested caller file survives
        // even though it is not literally named in that field. The two rules must not collapse.
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(join(destination, 'notes'), { recursive: true });
            writeFileSync(
                join(destination, 'manifest.json'),
                `${JSON.stringify({ pr: 42, generated: ['manifest.json'] })}\n`
            );
            writeFileSync(join(destination, 'notes', 'caller-note.md'), 'keep me\n');

            installBundleAtomically(destination, {
                'manifest.json': `${JSON.stringify({ pr: 42, headSha: 'new', generated: ['manifest.json'] })}\n`,
            });

            expect(readFileSync(join(destination, 'notes', 'caller-note.md'), 'utf8')).toBe('keep me\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('drops a nested file but keeps a root file when the previous generated set is unknown', () => {
        // No manifest.json at all, so the previous generated set is unknown: classification falls
        // back to position rather than name. The root caller file survives; the nested one — which
        // looks exactly like a decision file a since-moved base stopped producing — does not.
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(join(destination, 'contracts', '.agents', 'decisions'), { recursive: true });
            writeFileSync(join(destination, 'review.json'), 'caller content\n');
            writeFileSync(
                join(destination, 'contracts', '.agents', 'decisions', '0027-doomed.md'),
                'a decision main has since deleted\n'
            );

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
            expect(existsSync(join(destination, 'contracts', '.agents', 'decisions', '0027-doomed.md'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves a root dossier.json but treats a nested contracts/dossier.json as generated', () => {
        // dossier.json is a caller document at the bundle root only: the caller names it, but with no
        // previous manifest recording what a run generated, classification still falls back to
        // position, so a nested dossier.json is dropped rather than carried forward.
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(join(destination, 'contracts'), { recursive: true });
            writeFileSync(join(destination, 'dossier.json'), 'caller dossier\n');
            writeFileSync(join(destination, 'contracts', 'dossier.json'), 'nested dossier\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'dossier.json'), 'utf8')).toBe('caller dossier\n');
            expect(existsSync(join(destination, 'contracts', 'dossier.json'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves review.json across a re-install of a bundle with no manifest.json', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'review.json'), 'caller content\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('preserves review.json across a re-install of a bundle with an unparseable manifest.json', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), 'not json{{{\n');
            writeFileSync(join(destination, 'review.json'), 'caller content\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('treats a manifest generated array containing a non-string element as unknown, dropping a nested file', () => {
        // If the element-type guard were relaxed to accept anything, `[ 'manifest.json', 7 ]` would
        // be read as a KNOWN previous set and the nested file below would survive under the union
        // rule instead of being dropped under the unknown-set rootOnly rule — that difference is
        // what this test observes, not just whether the root file survives (both paths keep that).
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(join(destination, 'contracts'), { recursive: true });
            writeFileSync(
                join(destination, 'manifest.json'),
                `${JSON.stringify({ pr: 42, generated: ['manifest.json', 7] })}\n`
            );
            writeFileSync(join(destination, 'review.json'), 'caller content\n');
            writeFileSync(join(destination, 'contracts', 'nested.md'), 'nested\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
            expect(existsSync(join(destination, 'contracts', 'nested.md'))).toBe(false);
        } finally {
            removeTempRoot(root);
        }
    });

    it('leaves the destination untouched, caller files included, when writing staging throws', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), '{"pr":42}\n');
            writeFileSync(join(destination, 'review.json'), 'caller content\n');

            // 'a' is written as a file, then 'a/b' asks to create a directory at that same path —
            // Node's recursive mkdir throws ENOTDIR, forcing the write loop to fail mid-staging.
            expect(() => installBundleAtomically(destination, { a: 'x', 'a/b': 'y' })).toThrow();

            expect(readFileSync(join(destination, 'manifest.json'), 'utf8')).toBe('{"pr":42}\n');
            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
            expect(readdirSync(root)).toEqual(['42-head']);
        } finally {
            removeTempRoot(root);
        }
    });

    it('leaves the destination and its caller files untouched when a preservation copy fails', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), '{"pr":42}\n');
            writeFileSync(join(destination, 'review.json'), 'caller content\n');
            // A caller file literally named `contracts` collides with the `contracts/` directory
            // this install generates: staging already holds `contracts/AGENTS.md` as a directory by
            // the time preservation tries to write the caller's flat file to that same path, so the
            // copy hits EISDIR. This must fail while `destination` is still live and untouched — it
            // would fail with `destination` already renamed away if preservation ran after the
            // destination-to-previous rename instead of before it.
            writeFileSync(join(destination, 'contracts'), 'not a directory\n');

            expect(() => installBundleAtomically(destination, { 'contracts/AGENTS.md': 'agents content\n' })).toThrow();

            expect(readFileSync(join(destination, 'manifest.json'), 'utf8')).toBe('{"pr":42}\n');
            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
            expect(readFileSync(join(destination, 'contracts'), 'utf8')).toBe('not a directory\n');
            expect(readdirSync(root)).toEqual(['42-head']);
        } finally {
            removeTempRoot(root);
        }
    });

    it('drops a file the previous run generated but this run does not, rather than treating it as caller-written', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(join(destination, 'contracts'), { recursive: true });
            writeFileSync(
                join(destination, 'manifest.json'),
                `${JSON.stringify({
                    pr: 42,
                    baseSha: 'old-base',
                    headSha: 'head',
                    generated: ['manifest.json', 'contracts/0027-old.md'],
                })}\n`
            );
            writeFileSync(join(destination, 'contracts', '0027-old.md'), 'a decision main has since deleted\n');
            writeFileSync(join(destination, 'review.json'), 'caller content\n');

            installBundleAtomically(destination, {
                'manifest.json': `${JSON.stringify({
                    pr: 42,
                    baseSha: 'new-base',
                    headSha: 'head',
                    generated: ['manifest.json'],
                })}\n`,
            });

            expect(existsSync(join(destination, 'contracts', '0027-old.md'))).toBe(false);
            expect(readFileSync(join(destination, 'review.json'), 'utf8')).toBe('caller content\n');
        } finally {
            removeTempRoot(root);
        }
    });

    it('leaves no .previous- or .staging- sibling after a successful re-install', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            mkdirSync(destination, { recursive: true });
            writeFileSync(join(destination, 'manifest.json'), '{"pr":42}\n');

            installBundleAtomically(destination, { 'manifest.json': '{"pr":42,"headSha":"new"}\n' });

            expect(readdirSync(root)).toEqual(['42-head']);
        } finally {
            removeTempRoot(root);
        }
    });

    describe('isProcessAlive', () => {
        it('returns true for process.pid', () => {
            expect(isProcessAlive(process.pid)).toBe(true);
        });

        it('returns false for invalid and unallocated process ids', () => {
            expect(isProcessAlive(0)).toBe(false);
            expect(isProcessAlive(-1)).toBe(false);
            expect(isProcessAlive(Number.NaN)).toBe(false);
            expect(isProcessAlive(1.5)).toBe(false);
            expect(isProcessAlive(2147483647)).toBe(false);
        });
    });

    describe('sweepStaleBundleSiblings', () => {
        it('reclaims dead .staging-* and .previous-* sibling directories when process is dead', () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
            const destination = join(root, '42-head');
            try {
                const deadStaging = join(root, '42-head.staging-99999-1000');
                const deadPrevious = join(root, '42-head.previous-99999-2000');
                mkdirSync(deadStaging, { recursive: true });
                mkdirSync(deadPrevious, { recursive: true });
                writeFileSync(join(deadStaging, 'file.txt'), 'stale staging');
                writeFileSync(join(deadPrevious, 'file.txt'), 'stale previous');

                sweepStaleBundleSiblings(destination, (pid) => pid !== 99999);

                expect(existsSync(deadStaging)).toBe(false);
                expect(existsSync(deadPrevious)).toBe(false);
            } finally {
                removeTempRoot(root);
            }
        });

        it('preserves active sibling directories when process is alive', () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
            const destination = join(root, '42-head');
            try {
                const activeStaging = join(root, '42-head.staging-12345-1000');
                const activePrevious = join(root, '42-head.previous-12345-2000');
                mkdirSync(activeStaging, { recursive: true });
                mkdirSync(activePrevious, { recursive: true });

                sweepStaleBundleSiblings(destination, (pid) => pid === 12345);

                expect(existsSync(activeStaging)).toBe(true);
                expect(existsSync(activePrevious)).toBe(true);
            } finally {
                removeTempRoot(root);
            }
        });

        it('ignores non-directory entries and entries that do not match the staging/previous pattern', () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
            const destination = join(root, '42-head');
            try {
                const nonDirMatching = join(root, '42-head.staging-99999-1000');
                const otherDir = join(root, 'other-dir');
                const otherFile = join(root, 'some-file.txt');
                const nonMatchingDir = join(root, '42-head.other-99999-1000');

                writeFileSync(nonDirMatching, 'not a dir');
                mkdirSync(otherDir, { recursive: true });
                writeFileSync(otherFile, 'hello');
                mkdirSync(nonMatchingDir, { recursive: true });

                sweepStaleBundleSiblings(destination, () => false);

                expect(existsSync(nonDirMatching)).toBe(true);
                expect(existsSync(otherDir)).toBe(true);
                expect(existsSync(otherFile)).toBe(true);
                expect(existsSync(nonMatchingDir)).toBe(true);
            } finally {
                removeTempRoot(root);
            }
        });

        it('returns cleanly when destination parent directory does not exist', () => {
            const nonExistentDestination = join(tmpdir(), `non-existent-${Date.now()}`, 'sub', 'bundle');
            expect(() => sweepStaleBundleSiblings(nonExistentDestination)).not.toThrow();
        });
    });

    it('cleans up dead staging siblings while installing the new bundle', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-bundle-'));
        const destination = join(root, '42-head');
        try {
            const deadStaging = join(root, '42-head.staging-99999-1000');
            const deadPrevious = join(root, '42-head.previous-99999-2000');
            const liveStaging = join(root, '42-head.staging-12345-3000');
            mkdirSync(deadStaging, { recursive: true });
            mkdirSync(deadPrevious, { recursive: true });
            mkdirSync(liveStaging, { recursive: true });
            writeFileSync(join(deadStaging, 'orphan.txt'), 'stale');

            installBundleAtomically(
                destination,
                { 'manifest.json': '{"pr":42,"headSha":"new"}\n' },
                (pid) => pid === 12345
            );

            expect(existsSync(deadStaging)).toBe(false);
            expect(existsSync(deadPrevious)).toBe(false);
            expect(existsSync(liveStaging)).toBe(true);
            expect(existsSync(destination)).toBe(true);
            expect(readFileSync(join(destination, 'manifest.json'), 'utf8')).toContain('new');
        } finally {
            removeTempRoot(root);
        }
    });
});

describe('live base ref validation and merge-base resolution', () => {
    const shaR = '1'.repeat(40);
    const shaM = '2'.repeat(40);
    const shaA = '3'.repeat(40);
    const shaF = '4'.repeat(40);
    const shaH = '5'.repeat(40);

    it.each(['main', 'agent/12/work', 'release/v1.2'])('accepts valid branch name %s', (name) => {
        expect(isValidBranchRefName(name)).toBe(true);
    });

    it.each([
        '',
        ' main',
        'main ',
        'main\n',
        'main\x00',
        'main\x7F',
        'main branch',
        '-main',
        '/main',
        'main/',
        'main.',
        'main//sub',
        '../main',
        'main..sub',
        'main@{0}',
        '@',
        'main:refs/remotes/origin/main',
        'main~1',
        'main^1',
        'main?x',
        'main*x',
        'main[0]',
        'main\\sub',
        '.hidden',
        'foo/.bar',
        'main.lock',
        'foo/bar.lock',
    ])('rejects invalid branch name %j', (name) => {
        expect(isValidBranchRefName(name)).toBe(false);
    });

    it('requests title and body only for review PR reads and accepts stale baseRefOid with newer target', () => {
        const calls: string[][] = [];
        const gh = (args: string[]) => {
            calls.push(args);
            return livePullRequestGraphQlResponse({
                number: 42,
                title: 'child',
                body: 'body text',
                baseRefName: 'main',
                baseRefOid: shaR,
                baseRefTargetOid: shaA,
                headRefOid: shaH,
            });
        };
        expect(readReviewPullRequest(gh, 42)).toEqual({
            number: 42,
            title: 'child',
            body: 'body text',
            state: 'OPEN',
            headRefName: 'agent/12/work',
            headRefOid: shaH,
            baseRefName: 'main',
            baseRefOid: shaR,
            baseRefTargetOid: shaA,
        });
        expect(calls[0]?.join(' ')).toContain('title body');

        const base = readLivePullRequestBase(gh, 42, 'live review comparison');
        expect(base).toEqual({
            number: 42,
            state: 'OPEN',
            headRefName: 'agent/12/work',
            headRefOid: shaH,
            baseRefName: 'main',
            baseRefOid: shaR,
            baseRefTargetOid: shaA,
        });
        expect(calls[1]?.join(' ')).not.toContain('title');
        expect(calls[1]?.join(' ')).not.toContain('body');
    });

    it.each([
        ['GraphQL errors present', { errors: [{ message: 'boom' }] }, 'invalid GraphQL pull request response'],
        ['empty GraphQL errors array', { errors: [] }, 'invalid GraphQL pull request response'],
        ['wrong repository', { repositoryNameWithOwner: 'other/repo' }, 'repository mismatch'],
        ['number mismatch', { number: 99 }, 'pull request number mismatch'],
        ['empty state', { state: '' }, 'missing pull request state'],
        ['invalid headRefOid (45-char hex)', { headRefOid: 'a'.repeat(45) }, 'invalid pull request headRefOid'],
        ['whitespace headRefName', { headRefName: ' agent/12 ' }, 'invalid pull request headRefName'],
        ['invalid baseRefOid (45-char hex)', { baseRefOid: 'b'.repeat(45) }, 'invalid pull request baseRefOid'],
        ['null baseRef', { baseRef: null }, 'baseRef is unavailable'],
        ['missing baseRef', { baseRef: undefined }, 'baseRef is unavailable'],
        [
            'mismatched baseRef name',
            {
                baseRef: {
                    name: 'other',
                    prefix: 'refs/heads/',
                    repository: { nameWithOwner: 'jcosta33/sourdaw' },
                    target: { __typename: 'Commit', oid: shaA },
                },
            },
            'baseRef name mismatch',
        ],
        [
            'non-branch baseRef prefix',
            {
                baseRef: {
                    name: 'main',
                    prefix: 'refs/tags/',
                    repository: { nameWithOwner: 'jcosta33/sourdaw' },
                    target: { __typename: 'Commit', oid: shaA },
                },
            },
            'baseRef is not a branch ref',
        ],
        [
            'wrong baseRef repository',
            {
                baseRef: {
                    name: 'main',
                    prefix: 'refs/heads/',
                    repository: { nameWithOwner: 'fork/sourdaw' },
                    target: { __typename: 'Commit', oid: shaA },
                },
            },
            'baseRef repository mismatch',
        ],
        [
            'non-Commit baseRef target',
            {
                baseRef: {
                    name: 'main',
                    prefix: 'refs/heads/',
                    repository: { nameWithOwner: 'jcosta33/sourdaw' },
                    target: { __typename: 'Tag', oid: shaA },
                },
            },
            'baseRef target is not a valid commit',
        ],
        [
            'invalid baseRef target oid',
            {
                baseRef: {
                    name: 'main',
                    prefix: 'refs/heads/',
                    repository: { nameWithOwner: 'jcosta33/sourdaw' },
                    target: { __typename: 'Commit', oid: 'not-a-sha' },
                },
            },
            'baseRef target is not a valid commit',
        ],
        [
            '45-char baseRef target oid',
            {
                baseRef: {
                    name: 'main',
                    prefix: 'refs/heads/',
                    repository: { nameWithOwner: 'jcosta33/sourdaw' },
                    target: { __typename: 'Commit', oid: 'c'.repeat(45) },
                },
            },
            'baseRef target is not a valid commit',
        ],
        ['invalid baseRefName', { baseRefName: 'main:refs/remotes/origin/main' }, 'invalid pull request baseRefName'],
        ['parent-traversal baseRefName', { baseRefName: '../main' }, 'invalid pull request baseRefName'],
        ['dash-prefixed baseRefName', { baseRefName: '-main' }, 'invalid pull request baseRefName'],
    ])('fails closed for %s', (_label, overrides, expected) => {
        const gh = () =>
            livePullRequestGraphQlResponse({
                baseRefOid: shaR,
                baseRefTargetOid: shaA,
                headRefOid: shaH,
                ...overrides,
            });
        expect(() => readLivePullRequestBase(gh, 42, 'test')).toThrow(expected);
    });

    it('fails closed in readReviewPullRequest for missing or invalid title and body', () => {
        const missingTitle = () =>
            livePullRequestGraphQlResponse({
                baseRefOid: shaR,
                baseRefTargetOid: shaA,
                headRefOid: shaH,
                body: 'ok',
            });
        expect(() => readReviewPullRequest(missingTitle, 42)).toThrow('missing pull request title');

        const nonStringTitle = () =>
            JSON.stringify({
                data: {
                    repository: {
                        nameWithOwner: 'jcosta33/sourdaw',
                        pullRequest: {
                            number: 42,
                            title: 123,
                            body: 'ok',
                            state: 'OPEN',
                            headRefName: 'agent/12/work',
                            headRefOid: shaH,
                            baseRefName: 'main',
                            baseRefOid: shaR,
                            baseRef: {
                                name: 'main',
                                prefix: 'refs/heads/',
                                repository: { nameWithOwner: 'jcosta33/sourdaw' },
                                target: { __typename: 'Commit', oid: shaA },
                            },
                        },
                    },
                },
            });
        expect(() => readReviewPullRequest(nonStringTitle, 42)).toThrow('missing pull request title');

        const invalidBody = () =>
            JSON.stringify({
                data: {
                    repository: {
                        nameWithOwner: 'jcosta33/sourdaw',
                        pullRequest: {
                            number: 42,
                            title: 'child',
                            body: 456,
                            state: 'OPEN',
                            headRefName: 'agent/12/work',
                            headRefOid: shaH,
                            baseRefName: 'main',
                            baseRefOid: shaR,
                            baseRef: {
                                name: 'main',
                                prefix: 'refs/heads/',
                                repository: { nameWithOwner: 'jcosta33/sourdaw' },
                                target: { __typename: 'Commit', oid: shaA },
                            },
                        },
                    },
                },
            });
        expect(() => readReviewPullRequest(invalidBody, 42)).toThrow('invalid pull request body');
    });

    it('fails closed in fetchLiveBaseAndHead for invalid ref name, invalid SHAs, and non-SHA rev-parse output', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-fetch-base-validate-'));
        const objectsDir = join(root, 'objects');
        mkdirSync(objectsDir, { recursive: true });
        try {
            const makeRepo = (revParseResult: string) => ({
                capture: (args: string[]) => {
                    if (args.includes('--git-path')) {
                        return objectsDir;
                    }
                    if (args.includes('--show-object-format')) {
                        return 'sha1';
                    }
                    if (args.includes('for-each-ref')) {
                        return '';
                    }
                    if (args.includes('refs/sourdaw-review-base^{commit}')) {
                        return revParseResult;
                    }
                    throw new Error(`unexpected capture: ${args.join(' ')}`);
                },
                run: () => undefined,
            });
            const credential = { token: ['ghs', 'fixture'].join('_'), helperDir: root };

            expect(() =>
                fetchLiveBaseAndHead(makeRepo(shaA), credential, {
                    baseRefName: '../main',
                    baseRefTargetOid: shaA,
                    baseRefOid: shaR,
                    headRefOid: shaH,
                })
            ).toThrow('invalid base branch name');

            expect(() =>
                fetchLiveBaseAndHead(makeRepo(shaA), credential, {
                    baseRefName: 'main',
                    baseRefTargetOid: 'a'.repeat(45),
                    baseRefOid: shaR,
                    headRefOid: shaH,
                })
            ).toThrow('invalid commit SHA for live base and head fetch');

            expect(() =>
                fetchLiveBaseAndHead(makeRepo('not-a-sha'), credential, {
                    baseRefName: 'main',
                    baseRefTargetOid: shaA,
                    baseRefOid: shaR,
                    headRefOid: shaH,
                })
            ).toThrow('did not resolve to a commit SHA');

            expect(() =>
                fetchLiveBaseAndHead(makeRepo('f'.repeat(45)), credential, {
                    baseRefName: 'main',
                    baseRefTargetOid: shaA,
                    baseRefOid: shaR,
                    headRefOid: shaH,
                })
            ).toThrow('did not resolve to a commit SHA');
        } finally {
            removeTempRoot(root);
        }
    });

    it('fails closed in resolveActualBaseMergeBase for invalid ref name, empty SHA, and empty merge-base', () => {
        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: '-main',
                reportedBaseOid: shaR,
                actualBaseOid: shaA,
                fetchedBaseOid: shaA,
                headOid: shaH,
                mergeBase: () => shaM,
            })
        ).toThrow('invalid base branch name');

        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: '',
                actualBaseOid: shaA,
                fetchedBaseOid: shaA,
                headOid: shaH,
                mergeBase: () => shaM,
            })
        ).toThrow('missing commit SHA while resolving actual base merge-base');

        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: shaA,
                actualBaseOid: shaA,
                fetchedBaseOid: shaA,
                headOid: shaH,
                mergeBase: () => '',
            })
        ).toThrow('could not resolve merge-base');
    });

    it('resolves merge-base from actual base and allows unrelated fast-forward advancement', () => {
        const mergeBase = (left: string, right: string) => {
            if (left === shaR && right === shaA) {
                return shaR;
            }
            if (left === shaA && right === shaF) {
                return shaA;
            }
            if ((left === shaA || left === shaF) && right === shaH) {
                return shaM;
            }
            throw new Error(`unexpected merge-base(${left}, ${right})`);
        };
        expect(
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: shaR,
                actualBaseOid: shaA,
                fetchedBaseOid: shaF,
                headOid: shaH,
                mergeBase,
            })
        ).toBe(shaM);
    });

    it('refuses reported baseRefOid rollback, divergent base, non-FF fetch, and merge-base-shifting race', () => {
        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: shaR,
                actualBaseOid: shaA,
                fetchedBaseOid: shaA,
                headOid: shaH,
                mergeBase: () => shaA,
            })
        ).toThrow('is not an ancestor of live base main');

        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: shaR,
                actualBaseOid: shaA,
                fetchedBaseOid: shaA,
                headOid: shaH,
                mergeBase: () => shaM,
            })
        ).toThrow('is not an ancestor of live base main');

        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: shaA,
                actualBaseOid: shaA,
                fetchedBaseOid: shaF,
                headOid: shaH,
                mergeBase: () => shaR,
            })
        ).toThrow('moved non-fast-forward');

        expect(() =>
            resolveActualBaseMergeBase({
                baseRefName: 'main',
                reportedBaseOid: shaA,
                actualBaseOid: shaA,
                fetchedBaseOid: shaF,
                headOid: shaH,
                mergeBase: (left, right) => {
                    if (left === shaA && right === shaF) {
                        return shaA;
                    }
                    if (left === shaA && right === shaH) {
                        return shaR;
                    }
                    return shaM;
                },
            })
        ).toThrow('changed merge-base');
    });

    it('bundles only authored delta when baseRefOid is stale and refuses deleted remote base branch', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-review-stale-base-')));
        const remote = join(root, 'remote.git');
        const writer = join(root, 'writer');
        const local = join(root, 'local');
        const gitDir = join(root, '.gh');
        try {
            mkdirSync(gitDir, { recursive: true });
            git(root, 'init', '--bare', remote);
            git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
            git(root, 'clone', remote, writer);
            git(writer, 'config', 'user.email', 'review-test@example.com');
            git(writer, 'config', 'user.name', 'Review Test');
            git(writer, 'checkout', '-b', 'main');
            writeFileSync(join(writer, 'r.txt'), 'R\n');
            const baseR = commitAll(writer, 'R');
            git(writer, 'push', '-u', 'origin', 'main');
            git(root, 'clone', remote, local);

            git(writer, 'checkout', '-b', 'agent/parent');
            writeFileSync(join(writer, 'p.txt'), 'landed parent\n');
            commitAll(writer, 'P');
            git(writer, 'checkout', 'main');
            git(writer, 'merge', '--no-ff', 'agent/parent', '-m', 'merge parent');
            const baseM = git(writer, 'rev-parse', 'HEAD');
            writeFileSync(join(writer, 'a.txt'), 'newer main\n');
            const baseA = commitAll(writer, 'A');
            writeFileSync(join(writer, 'f.txt'), 'unrelated main advance\n');
            const baseF = commitAll(writer, 'F');
            git(writer, 'push', 'origin', 'main');

            git(writer, 'checkout', '-b', 'agent/child', baseR);
            git(writer, 'merge', '--no-ff', baseM, '-m', 'reconcile M');
            writeFileSync(join(writer, 'child.txt'), 'child delta\n');
            const headH = commitAll(writer, 'H');
            git(writer, 'push', 'origin', 'agent/child');

            const realSpawnCapture = githubAppIdentity.spawnCapture;
            const captureSpy = vi
                .spyOn(githubAppIdentity, 'spawnCapture')
                .mockImplementation((command, args, options) => {
                    if (command === 'gh' && args.includes('graphql')) {
                        return livePullRequestGraphQlResponse({
                            number: 42,
                            title: 'child delta',
                            body: 'body',
                            baseRefName: 'main',
                            baseRefOid: baseR,
                            baseRefTargetOid: baseA,
                            headRefName: 'agent/child',
                            headRefOid: headH,
                        });
                    }
                    const rewritten = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                    return realSpawnCapture(command, rewritten, options);
                });
            try {
                const session: GhSession = {
                    configDir: gitDir,
                    env: githubChildEnv(['ghs', 'fixture'].join('_'), gitDir),
                    dispose: () => undefined,
                };
                const actualShell = shellPort(session, local);
                const { port } = fakePort(local);
                port.pullRequest = () => actualShell.pullRequest(42);
                port.fetchBaseAndHead = actualShell.fetchBaseAndHead;
                port.mergeBase = actualShell.mergeBase;
                port.diff = actualShell.diff;
                port.numstat = actualShell.numstat;

                const destination = prepareReview(42, port);
                expect(readReviewBundleContext(destination)).toMatchObject({
                    pr: 42,
                    baseRefName: 'main',
                    baseSha: baseM,
                    headSha: headH,
                });
                const patch = readFileSync(join(destination, 'diff.patch'), 'utf8');
                expect(patch).toContain('child.txt');
                expect(patch).not.toContain('p.txt');
                expect(patch).not.toContain('a.txt');
                expect(patch).not.toContain('f.txt');
                expect(git(local, 'for-each-ref', 'refs/sourdaw-review-base')).toBe('');

                git(remote, 'update-ref', '-d', 'refs/heads/main');
                expect(() =>
                    actualShell.fetchBaseAndHead({
                        baseRefName: 'main',
                        baseRefTargetOid: baseF,
                        baseRefOid: baseR,
                        headRefOid: headH,
                    })
                ).toThrow(/refs\/heads\/main|couldn't find remote ref/i);
            } finally {
                captureSpy.mockRestore();
            }
        } finally {
            removeTempRoot(root);
        }
    });
});
