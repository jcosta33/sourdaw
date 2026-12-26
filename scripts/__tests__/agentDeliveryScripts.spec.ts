import { execFileSync, spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';

import { runAcceptReviewCli } from '../acceptReview.ts';
import { runConfirmReviewRepairsCli } from '../confirmReviewRepairs.ts';
import {
    DeliveryMergeRejectedError,
    coordinateDelivery,
    deliverPullRequest,
    shellPort,
    withPullRequestDeliveryLock,
} from '../deliverPullRequest.ts';
import {
    ORCHESTRATOR_USER_NODE_ID,
    AUTHOR_BOT_NODE_ID,
    REQUIRED_REPOSITORY,
    REVIEWER_BOT_NODE_ID,
} from '../githubAppIdentity.ts';
import {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV,
} from '../prContract.ts';
import {
    coordinatePublishReview,
    runPublishReviewCli,
    type PublishReviewCoordinatorDependencies,
} from '../publishReview.ts';
import { withPullRequestReviewPublicationMutationLock } from '../pullRequestMutationLock.ts';
import { githubTrackerIssuePort } from '../reconcileTrackerIssue.ts';
import { runRecoverPublishReviewLockCli } from '../recoverPublishReviewLock.ts';
import { runRepairReviewFindingCli } from '../repairReviewFinding.ts';
import { runResolveReviewThreadCli } from '../resolveThread.ts';
import { runReviewShadowStatusCli } from '../reviewShadowStatus.ts';
import { runRulesetHardeningCli } from '../rulesetHardening.ts';
import {
    BOOTSTRAP_PATH,
    assertTrustedSourceGraph,
    commandEntries,
    executeTrustedSnapshot,
    fetchOriginMain,
    GITHUB_ORIGIN_URL,
    resolveTrustedLauncherBinding,
    resolveTrustedExecutable,
    runTrustedGithubWriteCommand,
    snapshotComputedDynamicSpecifiers,
    snapshotImportSpecifiers,
    trustedDependencyGraphs,
    trustedDependencyPaths,
    trustedGitReadEnv,
    trustedSnapshotEnv,
    type TrustedGithubWriteCommand,
    type OriginFetchSpawn,
} from '../trustedGithubWriteBootstrap.ts';
import { trustedLocalImportClosure } from '../trustedLocalImportClosure.ts';

import { launcherFixtureOrigin, publishLauncherOrigin, writeLocalLauncher } from './fixtures/trustedLauncherOrigin.ts';
import { spawnBoundedSync } from './helpers/boundedProcessTree.ts';

import type {
    DeliveryAuthentication,
    DeliveryCoordinatorDependencies,
    DeliveryReceiptComment,
    DeliveryReceiptProof,
    DeliveryPort,
    GateProvenanceFacts,
    PersistedDeliveryReceiptAuthority,
    PersistedPreparedPostMergeValidation,
    PullRequestSnapshot,
    StackedPullRequest,
    TrackerCompletionPort,
} from '../deliverPullRequest.ts';
import type { ReconcileTrackerIssuePort } from '../trackerIssueReconciliation.ts';
import type { Readable, Writable } from 'node:stream';

// Cases that spawn git or node, or create and remove real fixture directories, pass an explicit 30 s ceiling
// because they measured up to ~6 s on a loaded machine (#5229). In-memory cases keep vitest's 5 s default so an
// injected delay in them still fails.

const stackSummarySources = [
    'scripts/stackedLanes.ts',
    'scripts/laneStackForkMarkers.ts',
    'scripts/reviewDiffSummary.ts',
    'scripts/wasm-artifacts.ts',
    'scripts/wasmToolchainPins.ts',
    'scripts/workspaceManifestFingerprint.ts',
];
const approvalSources = [
    'scripts/reviewApprovalFormat.ts',
    'scripts/reviewApprovalContext.ts',
    'scripts/reviewPolicyMarker.ts',
    ...stackSummarySources,
];

function removeTemporaryDirectory(root: string): void {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

function runGit(repository: string, args: string[]): string {
    const env = { ...process.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    return execFileSync('git', args, { cwd: repository, env, encoding: 'utf8' }).trim();
}

function initializeDeliveryLockRepository(root: string): void {
    runGit(root, ['init', '--quiet']);
}

/**
 * Commits one base file and returns its oid, giving a workflow classification read a real commit
 * to diff: the coordinator derives the merge-diff classification from the snapshot's base and head
 * oids, so a stub snapshot needs oids `git diff` can actually resolve in the case's primary root.
 */
function commitBase(root: string): string {
    runGit(root, ['config', 'user.name', 'Fixture']);
    runGit(root, ['config', 'user.email', 'fixture@example.com']);
    writeFileSync(join(root, 'base.txt'), 'base\n');
    runGit(root, ['add', 'base.txt']);
    runGit(root, ['commit', '--no-gpg-sign', '--quiet', '-m', 'chore: base']);
    return runGit(root, ['rev-parse', 'HEAD']);
}

/**
 * Acquiring a delivery lock records the owner's process fence, which the lock module reads through
 * the launcher-resolved `ps`. These cases run outside that launcher, so they supply their own.
 */
function writeTrustedPsFixture(root: string): () => void {
    const executable = join(root, 'ps');
    const previous = process.env.SOURDAW_TRUSTED_PS_PATH;
    writeFileSync(
        executable,
        '#!/bin/sh\nif [ "$2" = "pgid=" ]; then printf "%s\\n" "$4"; else printf "%s\\n" "owner-process-start"; fi\n'
    );
    chmodSync(executable, 0o700);
    process.env.SOURDAW_TRUSTED_PS_PATH = executable;
    return () => {
        if (previous === undefined) {
            delete process.env.SOURDAW_TRUSTED_PS_PATH;
        } else {
            process.env.SOURDAW_TRUSTED_PS_PATH = previous;
        }
    };
}

function deliveryLockRef(number: number): string {
    return `refs/sourdaw/delivery/pr-${number}`;
}

function deliveryReceiptAuthorityRef(number: number): string {
    return `refs/sourdaw/delivery-receipt/pr-${number}`;
}

function writeDeliveryLockOwner(root: string, number: number, contents: string): string {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: root,
        encoding: 'utf8',
        input: contents,
    }).trim();
    runGit(root, ['update-ref', deliveryLockRef(number), oid]);
    return oid;
}

function readDeliveryLockOid(root: string, number: number): string {
    return runGit(root, ['rev-parse', '--verify', deliveryLockRef(number)]);
}

function deliveryLockExists(root: string, number: number): boolean {
    try {
        readDeliveryLockOid(root, number);
        return true;
    } catch {
        return false;
    }
}

function writeDeliveryReceiptAuthority(root: string, number: number, contents: string): string {
    const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: root,
        encoding: 'utf8',
        input: contents,
    }).trim();
    runGit(root, ['update-ref', deliveryReceiptAuthorityRef(number), oid]);
    return oid;
}

function readDeliveryReceiptAuthorityOid(root: string, number: number): string {
    return runGit(root, ['show-ref', '--verify', '--hash', deliveryReceiptAuthorityRef(number)]);
}

function writeRawRef(root: string, ref: string, contents: string): void {
    const gitDir = runGit(root, ['rev-parse', '--git-dir']);
    const path = join(root, gitDir, ref);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
}

type CompleteDeliveryReceiptProof = DeliveryReceiptProof & {
    commentIds: string[];
    editedCommentIds: string[];
};

function deliveryReceiptProof(
    comments: DeliveryReceiptComment[],
    editedCommentIds: string[] = []
): CompleteDeliveryReceiptProof {
    return {
        totalCount: comments.length,
        latestCommentId: comments.at(-1)?.id,
        commentIds: comments.map((comment) => comment.id),
        editedCommentIds,
    };
}

async function expectAmbiguousDeliveryMutationRetainsOwner(
    operation: (root: string, number: number) => Promise<void>
): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
    const number = 2495;
    initializeDeliveryLockRepository(root);
    const restorePs = writeTrustedPsFixture(root);
    let reacquired = false;

    try {
        await expect(operation(root, number)).rejects.toThrow('remote mutation result is indeterminate');
        const retainedOwnerOid = readDeliveryLockOid(root, number);
        expect(retainedOwnerOid).not.toBe('');

        await expect(
            withPullRequestDeliveryLock(root, number, async () => {
                reacquired = true;
            })
        ).rejects.toThrow(/already being delivered/);
        expect(reacquired).toBe(false);
        expect(readDeliveryLockOid(root, number)).toBe(retainedOwnerOid);
    } finally {
        restorePs();
        removeTemporaryDirectory(root);
    }
}

/** One health-gates run whose only attempt's Gate job is the head's one succeeded Gate check run. */
function cleanGateProvenance(head: string): GateProvenanceFacts {
    return {
        commitStatusContexts: [],
        gateCheckRuns: [
            { id: 2002, status: 'completed', conclusion: 'success', appNodeId: 'MDM6QXBwMTUzNjg=', checkSuiteId: 1000 },
        ],
        workflowRuns: [
            {
                id: 100,
                path: '.github/workflows/health-gates.yml',
                headSha: head,
                checkSuiteId: 1000,
                runAttempt: 1,
                attempts: [
                    {
                        attempt: 1,
                        conclusion: 'success',
                        jobs: [
                            { id: 2001, name: 'Plan required checks', conclusion: 'success' },
                            { id: 2002, name: 'Gate', conclusion: 'success' },
                        ],
                    },
                ],
            },
        ],
    };
}

function pullRequestSnapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
    return {
        number: 2495,
        // Opened before the risk-plan policy: these ports bind a legacy, plan-less review bundle.
        createdAt: '2026-09-18T12:00:00Z',
        state: 'OPEN',
        isDraft: false,
        title: 'fix(delivery): keep recovery fenced',
        body: [
            '### 🎯 What does this PR do?',
            'Keep delivery stable.',
            '',
            '### 🧪 How to test',
            'Run the focused delivery checks.',
            '',
            '### 🖼️ Screenshots',
            'None.',
            '',
            '### 📌 Related issues & additional notes',
            'Closes #2406',
        ].join('\n'),
        headRefName: 'agent/2495/delivery-lock',
        headRefOid: 'a'.repeat(40),
        baseRefName: 'main',
        baseRefOid: 'b'.repeat(40),
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED',
        changedFiles: 1,
        additions: 2,
        deletions: 1,
        mergedByActorNodeId: null,
        ...overrides,
    };
}

function ghPullRequestView(snapshot: PullRequestSnapshot, mergedBy: unknown): string {
    const { mergedByActorNodeId: _mergedByActorNodeId, ...rest } = snapshot;
    return JSON.stringify({ ...rest, mergedBy });
}

function ghMergedByGraphql(mergedBy: unknown): string {
    return JSON.stringify({
        data: {
            repository: {
                pullRequest: {
                    mergedBy,
                },
            },
        },
    });
}

function deliveryReceiptComment(body: string, id = 'comment-1'): DeliveryReceiptComment {
    return {
        id,
        body,
        authorNodeId: AUTHOR_BOT_NODE_ID,
        authorLogin: 'sourdaw-author[bot]',
        authorType: 'Bot',
        createdAt: '2026-08-29T08:00:00Z',
        updatedAt: '2026-08-29T08:00:00Z',
    };
}

type LockContender = {
    child: ChildProcessByStdio<Writable, Readable, Readable>;
    lines: AsyncIterableIterator<string>;
    stderr: string[];
    closed: Promise<[number | null, NodeJS.Signals | null]>;
};

type LockContenderStartup =
    | {
          kind: 'ready';
          value: string | undefined;
      }
    | {
          kind: 'closed';
          code: number | null;
          signal: NodeJS.Signals | null;
          stderr: string;
      };

function describeLockContenderStartup(index: number, outcome: LockContenderStartup): string {
    if (outcome.kind === 'ready') {
        return `contender ${index + 1}: stdout=${JSON.stringify(outcome.value ?? null)}`;
    }
    return `contender ${index + 1}: code=${outcome.code ?? 'null'} signal=${outcome.signal ?? 'null'} stderr=${JSON.stringify(outcome.stderr)}`;
}

async function waitForLockContenderReady(contender: LockContender): Promise<LockContenderStartup> {
    const outcome = await Promise.race([
        contender.lines.next().then((line) => ({ kind: 'line' as const, line })),
        contender.closed.then(([code, signal]) => ({ kind: 'closed' as const, code, signal })),
    ]);
    if (outcome.kind === 'line') {
        if (!outcome.line.done) {
            return { kind: 'ready', value: outcome.line.value };
        }
        const [code, signal] = await contender.closed;
        return {
            kind: 'closed',
            code,
            signal,
            stderr: contender.stderr.join('').trim(),
        };
    }
    return {
        kind: 'closed',
        code: outcome.code,
        signal: outcome.signal,
        stderr: contender.stderr.join('').trim(),
    };
}

async function contendForDeliveryLock(root: string): Promise<string[]> {
    const moduleUrl = pathToFileURL(join(import.meta.dirname, '../deliverPullRequest.ts')).href;
    const tsxImport = import.meta.resolve('tsx');
    const repositoryRoot = join(import.meta.dirname, '..', '..');
    const childSource = `
import { createInterface } from 'node:readline';
import { withPullRequestDeliveryLock } from ${JSON.stringify(moduleUrl)};

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const commands = input[Symbol.asyncIterator]();
console.log('ready');
await commands.next();
try {
    await withPullRequestDeliveryLock(${JSON.stringify(root)}, 2495, async () => {
        console.log('entered');
        await commands.next();
    });
    console.log('released');
} catch (error) {
    console.log('refused:' + (error instanceof Error ? error.message : String(error)));
} finally {
    input.close();
}
`;
    const startContender = (): LockContender => {
        const stdio: ['pipe', 'pipe', 'pipe'] = ['pipe', 'pipe', 'pipe'];
        const child = spawn(
            process.execPath,
            ['--no-warnings', '--import', tsxImport, '--input-type=module', '--eval', childSource],
            {
                cwd: repositoryRoot,
                stdio,
            }
        );
        const stderr: string[] = [];
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => stderr.push(chunk));
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
        return {
            child,
            lines,
            stderr,
            closed: once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>,
        };
    };
    const contenders = [startContender(), startContender()];

    try {
        const ready = await Promise.all(contenders.map(waitForLockContenderReady));
        if (ready.some((outcome) => outcome.kind === 'closed')) {
            expect.fail(ready.map((outcome, index) => describeLockContenderStartup(index, outcome)).join('\n'));
        }
        const readyValues = ready.map((outcome) => {
            if (outcome.kind !== 'ready') {
                expect.fail(`unexpected contender startup state: ${outcome.kind}`);
            }
            return outcome.value;
        });
        expect(readyValues).toEqual(['ready', 'ready']);
        for (const contender of contenders) {
            contender.child.stdin.write('go\n');
        }

        const outcomes = await Promise.all(contenders.map(({ lines }) => lines.next()));
        const values = outcomes.map((line) => line.value ?? '');
        const winner = contenders[values.findIndex((value) => value === 'entered')];
        expect(winner).toBeDefined();
        winner?.child.stdin.write('release\n');
        expect((await winner?.lines.next())?.value).toBe('released');
        for (const contender of contenders) {
            contender.child.stdin.end();
        }
        const exits = await Promise.all(contenders.map(({ closed }) => closed));
        expect(exits.map(([code]) => code)).toEqual([0, 0]);
        return values;
    } finally {
        for (const contender of contenders) {
            contender.child.kill();
        }
    }
}

/**
 * The real loader imports its trusted env names from `prContract.ts`, so any
 * fixture that copies the loader verbatim must give its `prContract` stub
 * those exports or Node refuses the import mid-launcher. Generated from the
 * real constants so a renamed binding fails this spec, not a delivery.
 */
const PR_CONTRACT_TRUSTED_ENV_STUB = [
    ['TRUSTED_PRIMARY_ROOT_ENV', TRUSTED_PRIMARY_ROOT_ENV],
    ['TRUSTED_COMMON_DIR_ENV', TRUSTED_COMMON_DIR_ENV],
    ['TRUSTED_GIT_PATH_ENV', TRUSTED_GIT_PATH_ENV],
    ['TRUSTED_GH_PATH_ENV', TRUSTED_GH_PATH_ENV],
    ['TRUSTED_PS_PATH_ENV', TRUSTED_PS_PATH_ENV],
    ['TRUSTED_POWERSHELL_PATH_ENV', TRUSTED_POWERSHELL_PATH_ENV],
    ['TRUSTED_ORIGIN_COMMIT_ENV', TRUSTED_ORIGIN_COMMIT_ENV],
    ['TRUSTED_GATE_WORKFLOW_ENV', TRUSTED_GATE_WORKFLOW_ENV],
]
    .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};\n`)
    .join('');

/**
 * The bound on one package-route spawn. Vitest cannot interrupt a synchronous spawn, so the
 * spawn's own bound turns a hang into a named failure, and it must kill the whole process tree:
 * a hung grandchild holding an inherited pipe would outlive a plain `execFileSync` timeout. A
 * spawn takes about half a second idle; a row runs up to four, so a hang can hold its row past
 * the row's 30 s budget, but never indefinitely (#7708).
 */
const PACKAGE_ROUTE_SPAWN_TIMEOUT_MS = 30_000;

function runPackageRoute(repository: string, args: string[]): string {
    const pnpmCli = process.env.npm_execpath;
    if (!pnpmCli) {
        throw new Error('The package-route fixture requires the active pnpm CLI path');
    }
    const javascriptCli = /\.(?:c|m)?js$/u.test(pnpmCli);
    const executable = javascriptCli ? process.execPath : pnpmCli;
    const cliArgs = javascriptCli ? [pnpmCli, ...args] : args;
    const result = spawnBoundedSync(
        executable,
        cliArgs,
        { cwd: repository, env: process.env, encoding: 'utf8' },
        PACKAGE_ROUTE_SPAWN_TIMEOUT_MS
    );
    if (result.status !== 0) {
        throw new Error(
            `pnpm ${args.join(' ')} exited with ${String(result.status ?? result.signal)}\n${result.stdout}${result.stderr}`
        );
    }
    return result.stdout;
}

function trustedPublishFixture(root: string, policy: string): void {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    for (const path of trustedDependencyPaths('lane:publish')) {
        writeFileSync(join(root, path), 'export {};\n', { flag: 'wx' });
    }
    writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({
            type: 'module',
            private: true,
            scripts: { 'lane:publish': 'node scripts/trustedGithubWriteBootstrap.ts lane:publish' },
        })
    );
    writeLocalLauncher(
        join(root, 'scripts/trustedGithubWriteBootstrap.ts'),
        launcherFixtureOrigin(root),
        readFileSync(join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'utf8')
    );
    writeFileSync(
        join(root, 'scripts/publishLane.ts'),
        "import { appendFileSync } from 'node:fs';\n" +
            "import { publishingPermission } from './githubAppIdentity.ts';\n" +
            `export async function runPublishLaneCli(args) { appendFileSync(args.at(-1), ${JSON.stringify(policy)} + ':' + publishingPermission + '\\n'); return 0; }\n`
    );
    writeFileSync(join(root, 'scripts/githubAppIdentity.ts'), 'export const publishingPermission = "ordinary";\n');
    writeFileSync(join(root, 'scripts/prContract.ts'), PR_CONTRACT_TRUSTED_ENV_STUB);
    runGit(root, ['init', '-b', 'main']);
    runGit(root, ['config', 'user.name', 'Fixture']);
    runGit(root, ['config', 'user.email', 'fixture@example.com']);
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '--no-gpg-sign', '-m', 'test: trusted publishing fixture']);
    runGit(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    publishLauncherOrigin((args) => runGit(root, args), launcherFixtureOrigin(root));
}

let trustedPublishPrimaryTemplateRoot: string | undefined;

function ensureTrustedPublishPrimaryTemplate(): string {
    if (trustedPublishPrimaryTemplateRoot !== undefined) {
        return join(trustedPublishPrimaryTemplateRoot, 'primary');
    }
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-publish-primary-template-'));
    const primary = join(root, 'primary');
    trustedPublishFixture(primary, 'primary');
    trustedPublishPrimaryTemplateRoot = root;
    return primary;
}

function cloneTrustedPublishPrimaryFixture(prefix: string): { fixtureRoot: string; primary: string } {
    const templatePrimary = ensureTrustedPublishPrimaryTemplate();
    const fixtureRoot = mkdtempSync(join(tmpdir(), prefix));
    const primary = join(fixtureRoot, 'primary');
    cpSync(templatePrimary, primary, { recursive: true });
    return { fixtureRoot, primary };
}

function trustedReviewMutationFixture(root: string, mutationLog: string): void {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({
            type: 'module',
            private: true,
            scripts: {
                'review:publish': 'node scripts/trustedGithubWriteBootstrap.ts review:publish',
                'review:resolve': 'node scripts/trustedGithubWriteBootstrap.ts review:resolve',
            },
        })
    );
    writeLocalLauncher(
        join(root, 'scripts/trustedGithubWriteBootstrap.ts'),
        launcherFixtureOrigin(root),
        readFileSync(join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'utf8')
    );
    writeFileSync(
        join(root, 'scripts/pullRequestMutationLock.ts'),
        [
            "import { appendFileSync } from 'node:fs';",
            'export async function withPullRequestMutationLock(_primaryRoot, _number, operation) {',
            `    appendFileSync(${JSON.stringify(mutationLog)}, 'pinned-lock\\n');`,
            '    return operation();',
            '}',
        ].join('\n')
    );
    writeFileSync(
        join(root, 'scripts/publishReview.ts'),
        [
            "import { appendFileSync } from 'node:fs';",
            "import { withPullRequestMutationLock } from './pullRequestMutationLock.ts';",
            'export async function runPublishReviewCli(args) {',
            '    await withPullRequestMutationLock(process.cwd(), 3239, async () => {',
            `        appendFileSync(${JSON.stringify(mutationLog)}, 'publish:auth:' + JSON.stringify(args) + '\\n');`,
            '    });',
            '    return 0;',
            '}',
        ].join('\n')
    );
    writeFileSync(
        join(root, 'scripts/resolveThread.ts'),
        [
            "import { appendFileSync } from 'node:fs';",
            'export async function runResolveReviewThreadCli(args) {',
            `    appendFileSync(${JSON.stringify(mutationLog)}, 'resolve:auth:' + JSON.stringify(args) + '\\n');`,
            '    return 0;',
            '}',
        ].join('\n')
    );
    writeFileSync(join(root, 'scripts/prContract.ts'), PR_CONTRACT_TRUSTED_ENV_STUB);
    for (const path of [
        'guardFailureReceipt.ts',
        'githubAppIdentity.ts',
        'tokenBearingChildPlacement.ts',
        'isolatedGitTransport.ts',
        'reconstructReviewRounds.ts',
        'reviewRoundEscalation.ts',
        'reviewAfterApproval.ts',
        'reviewPublicationShellPort.ts',
        'reviewPublicationEscalation.ts',
        'reviewPublicationRecoveryDocument.ts',
        'reviewPublicationLegacyIncidents.ts',
        'prepareReview.ts',
        'reviewBundleLocator.ts',
        'recoverPublishReviewLock.ts',
        'reviewCommentDiffPreflight.ts',
        'reviewDocumentParser.ts',
        'reviewDossier.ts',
        'reviewGeneralDossier.ts',
        'reviewFreshAdmission.ts',
        'reviewGeneralPublication.ts',
        'reviewPublicationRecoveryBinding.ts',
        'reviewDossierBindings.ts',
        'reviewDossierChain.ts',
        'reviewDossierReassessed.ts',
        'reviewDossierViews.ts',
        'evidenceSafety.ts',
        'canonicalRecord.ts',
        'reviewDossierPublication.ts',
        'reviewStructuralAdmission.ts',
        'reviewerModelDiversity.ts',
        'reviewRiskPolicy.ts',
        'savedProjectStatePaths.ts',
        'reviewRepair.ts',
        'repairReviewFinding.ts',
        'confirmReviewRepairs.ts',
        'reviewDiffSummary.ts',
        'wasm-artifacts.ts',
        'wasmToolchainPins.ts',
        'workspaceManifestFingerprint.ts',
        'reviewPublicationRecoveryReceipt.ts',
        'reviewPublicationRemoteInspection.ts',
        'reviewPublicationBinding.ts',
        'pullRequestReviewState.ts',
        ...approvalSources.map((path) => path.slice('scripts/'.length)),
    ]) {
        writeFileSync(join(root, 'scripts', path), 'export {};\n');
    }
    runGit(root, ['init', '-b', 'main']);
    runGit(root, ['config', 'user.name', 'Fixture']);
    runGit(root, ['config', 'user.email', 'fixture@example.com']);
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '--no-gpg-sign', '-m', 'test: trusted review mutation fixture']);
    runGit(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    publishLauncherOrigin((args) => runGit(root, args), launcherFixtureOrigin(root));
}

/**
 * Runs `deliver` through the launcher with one poisoned executed source and answers with the
 * refusal. Nothing may execute: a rule that refuses only once the command has started refuses
 * nothing, because `ERR_MODULE_NOT_FOUND` has already killed the delivery by then.
 */
async function snapshotRefusalFor(poisoned: string): Promise<string> {
    let executed = false;
    const run = runTrustedGithubWriteCommand('deliver', ['42'], {
        resolveOriginMain: () => 'trusted-sha',
        readOriginSource: (_commit, candidate) =>
            candidate === 'scripts/deliverPullRequest.ts' ? poisoned : 'trusted',
        executeSnapshot: async () => {
            executed = true;
            return 0;
        },
    });
    const refusal = await run.then(
        () => 'no refusal',
        (error: unknown) => String(error)
    );
    expect(executed).toBe(false);
    return refusal;
}

function runTrustedDeliverWithLoader(loader: string): Promise<number> {
    return runTrustedGithubWriteCommand('deliver', ['42'], {
        resolveOriginMain: () => 'trusted-sha',
        readOriginSource: (_commit, candidate) => (candidate === BOOTSTRAP_PATH ? loader : 'trusted'),
        executeSnapshot: async () => 0,
    });
}

function readRepositorySource(): (path: string) => string | undefined {
    const repositoryRoot = join(import.meta.dirname, '..', '..');
    return (path: string): string | undefined => {
        try {
            return readFileSync(join(repositoryRoot, path), 'utf8');
        } catch {
            return undefined;
        }
    };
}

/**
 * The per-command closure contract: the declared set must start with the loader, carry the runtime's
 * own entry path at `[1]`, and equal exactly the static local-import closure of that entry plus the
 * loader's own static closure. Entry and closure are both derived from the runtime, never from the
 * declared array under test, so a swapped or truncated declaration reddens.
 */
function assertDeclaredClosure(
    command: TrustedGithubWriteCommand,
    declared: readonly string[],
    readSource: (path: string) => string | undefined
): void {
    expect(declared[0], `${command} declared loader`).toBe(BOOTSTRAP_PATH);
    expect(declared[1], `${command} declared entry`).toBe(commandEntries[command].path);
    const expected = new Set(trustedLocalImportClosure(commandEntries[command].path, readSource));
    for (const path of trustedLocalImportClosure(BOOTSTRAP_PATH, readSource)) {
        expected.add(path);
    }
    expect(new Set(declared), `${command} declared closure`).toEqual(expected);
}

type WorkflowRecord = Record<string, unknown>;

const GATE_SUMMARY_NAME = 'Gate';
// A cancelled dependency must still reach the required aggregate's assertion.
const REQUIRED_GATE_CONDITION = '${{ always() }}';
const PULL_REQUEST_CONCURRENCY_GROUP = 'health-gates-${{ github.event.pull_request.number }}';
const CODEQL_CONDITION = "needs.decide.outputs.heavy == 'true'";

function asWorkflowRecord(value: unknown, label: string): WorkflowRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return value as WorkflowRecord;
}

function workflowRecordAt(record: WorkflowRecord, key: string): WorkflowRecord {
    return asWorkflowRecord(record[key], key);
}

function workflowArrayAt(record: WorkflowRecord, key: string): unknown[] {
    const value = record[key];
    if (!Array.isArray(value)) {
        throw new TypeError(`${key} must be an array`);
    }
    return value;
}

function workflowJob(candidate: WorkflowRecord, name: string): WorkflowRecord {
    return workflowRecordAt(workflowRecordAt(candidate, 'jobs'), name);
}

function workflowStep(owner: WorkflowRecord, name: string): WorkflowRecord {
    const step = workflowArrayAt(owner, 'steps').find(
        (candidate: unknown) => asWorkflowRecord(candidate, 'step').name === name
    );
    if (step === undefined) {
        throw new Error(`missing workflow step: ${name}`);
    }
    return asWorkflowRecord(step, name);
}

function healthGateWorkflow(): { document: ReturnType<typeof parseDocument>; workflow: WorkflowRecord } {
    const source = readFileSync(join(import.meta.dirname, '../../.github/workflows/health-gates.yml'), 'utf8');
    const document = parseDocument(source);
    if (document.errors.length > 0) {
        throw new Error(
            `health-gates.yml is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`
        );
    }
    return { document, workflow: asWorkflowRecord(document.toJS(), 'workflow') };
}

/** The reusable lane health-gates calls, where the validation legs — including `decide` — live. */
function validationWorkflow(): WorkflowRecord {
    const source = readFileSync(join(import.meta.dirname, '../../.github/workflows/validation.yml'), 'utf8');
    const document = parseDocument(source);
    if (document.errors.length > 0) {
        throw new Error(`validation.yml is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
    }
    return asWorkflowRecord(document.toJS(), 'validation workflow');
}

function stableRequiredGateSummary(workflow: WorkflowRecord): WorkflowRecord {
    for (const [jobId, value] of Object.entries(workflowRecordAt(workflow, 'jobs'))) {
        const name = asWorkflowRecord(value, jobId).name;
        if (typeof name !== 'string') {
            throw new TypeError(`${jobId} name must be a string`);
        }
        if (/\$\{\{\s*github\.(?:event|ref)/.test(name)) {
            throw new Error('workflow job check names must be event-independent');
        }
        if (jobId !== 'gate' && (name === GATE_SUMMARY_NAME || /['"]Gate['"]/.test(name))) {
            throw new Error('only the gate job may emit the stable Gate summary check name');
        }
    }
    const gate = workflowJob(workflow, 'gate');
    if (gate.name !== GATE_SUMMARY_NAME) {
        throw new Error('the gate job must emit the stable Gate summary check name');
    }
    return gate;
}

describe('package scripts and gitignore', () => {
    it.each([
        {
            label: 'author bot',
            graphQlMergedBy: { __typename: 'Bot', id: AUTHOR_BOT_NODE_ID },
            expectedActorNodeId: AUTHOR_BOT_NODE_ID,
        },
        {
            label: 'orchestrator user',
            graphQlMergedBy: { __typename: 'User', id: ORCHESTRATOR_USER_NODE_ID },
            expectedActorNodeId: ORCHESTRATOR_USER_NODE_ID,
        },
    ])('reads the immutable merger ID from GraphQL for a $label merger', ({ graphQlMergedBy, expectedActorNodeId }) => {
        const mergedSnapshot = pullRequestSnapshot({ state: 'MERGED' });
        const requests: Array<{ command: string; args: string[] }> = [];
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (command, args) => {
                    requests.push({ command, args });
                    if (args[0] === 'pr' && args[1] === 'view') {
                        return ghPullRequestView(mergedSnapshot, {
                            is_bot: true,
                            login: 'sourdaw-author[bot]',
                        });
                    }
                    if (args[0] === 'api' && args[1] === 'graphql') {
                        return ghMergedByGraphql(graphQlMergedBy);
                    }
                    throw new Error(`unexpected shell capture: ${command} ${args.join(' ')}`);
                },
                run: () => expect.fail('pullRequest should not run shell commands'),
            },
            {}
        );

        const snapshot = port.pullRequest(2495);

        expect(snapshot.mergedByActorNodeId).toBe(expectedActorNodeId);
        expect(requests).toHaveLength(2);
        expect(requests[0]?.args).toEqual([
            'pr',
            'view',
            '2495',
            '--repo',
            'jcosta33/sourdaw',
            '--json',
            expect.stringContaining('mergedBy'),
        ]);
        expect(requests[1]?.args).toContain('graphql');
        expect(
            requests[1]?.args.some((arg) => arg.includes('mergedBy{__typename ... on Bot{id} ... on User{id}}'))
        ).toBe(true);
    });

    it.each([
        { label: 'null merger', graphQlMergedBy: null },
        { label: 'user without ID', graphQlMergedBy: { __typename: 'User' } },
        { label: 'foreign bot', graphQlMergedBy: { __typename: 'Bot', id: 'B_foreign-bot-node-id' } },
        { label: 'foreign user', graphQlMergedBy: { __typename: 'User', id: 'foreign-user-node-id' } },
    ])('fails closed when GraphQL returns a $label for a merged PR', ({ graphQlMergedBy }) => {
        const mergedSnapshot = pullRequestSnapshot({ state: 'MERGED' });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    if (args[0] === 'pr' && args[1] === 'view') {
                        return ghPullRequestView(mergedSnapshot, {
                            is_bot: true,
                            login: 'sourdaw-author[bot]',
                        });
                    }
                    if (args[0] === 'api' && args[1] === 'graphql') {
                        return ghMergedByGraphql(graphQlMergedBy);
                    }
                    throw new Error(`unexpected shell capture: ${args.join(' ')}`);
                },
                run: () => expect.fail('pullRequest should not run shell commands'),
            },
            {}
        );

        expect(() => port.pullRequest(2495)).toThrow(/merger cannot be verified/);
    });

    it('recovers a final merged snapshot whose mergeability remains UNKNOWN', () => {
        const initial = pullRequestSnapshot();
        const final = pullRequestSnapshot({
            state: 'MERGED',
            mergeable: 'UNKNOWN',
            mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
        });
        const dependentBefore: StackedPullRequest = {
            number: 2601,
            state: 'OPEN',
            headRefName: 'agent/2601/stacked-dependent',
            headRefOid: 'c'.repeat(40),
            baseRefName: initial.headRefName,
        };
        let dependentAfter = { ...dependentBefore };
        let receiptBody = '';
        let receipt: DeliveryReceiptComment | undefined;
        let persistedReceiptAuthority: PersistedDeliveryReceiptAuthority | undefined;
        const retargets: Array<{ number: number; base: string }> = [];
        const trackerCompletions: number[] = [];
        const logs: string[] = [];
        const tracker: TrackerCompletionPort = {
            complete: (issueNumber) => {
                trackerCompletions.push(issueNumber);
            },
        };
        const port: DeliveryPort = {
            fetch: () => undefined,
            lintLedgerCrossing: () => ({ main: 'main', mergeBase: 'merge-base', paths: [] }),
            lintLedgerCrossingSince: () => expect.fail('an empty crossing reads no measurement'),
            ledgerMeasurementRuns: () => expect.fail('an empty crossing reads no measurement'),
            ledgerMeasurementPairRuns: () => expect.fail('an empty crossing reads no measurement'),
            liveLedgerMeasurementRuns: () => expect.fail('an empty crossing reads no measurement'),
            ledgerMeasurementJobs: () => expect.fail('an empty crossing reads no measurement'),
            pullRequest: (number) => {
                if (number === 2495) {
                    return receipt === undefined ? initial : final;
                }
                if (number === dependentBefore.number) {
                    return pullRequestSnapshot({
                        ...dependentAfter,
                        body: initial.body,
                        title: 'fix(delivery): dependent stays stable',
                        baseRefOid: initial.baseRefOid,
                        mergeable: 'MERGEABLE',
                        mergeStateStatus: 'CLEAN',
                        reviewDecision: 'APPROVED',
                        changedFiles: 1,
                        additions: 1,
                        deletions: 0,
                    });
                }
                return expect.fail(`unexpected pull request read: ${number}`);
            },
            gateProvenance: (_number, head) => cleanGateProvenance(head),
            gateRequiredCheckNames: () => new Set(['Gate']),
            gateRequiredSkipAliases: () => new Map(),
            headCheckRuns: () => [],
            requiredStatusCheckContexts: () => ['Gate'],
            reviewState: () => ({
                latestReviewerReviewDatabaseId: null,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 0,
            }),
            reviewBundleDeliveryAuthorization: () => ({ kind: 'legacy' }),
            dependents: (baseBranch) => (dependentAfter.baseRefName === baseBranch ? [dependentAfter] : []),
            repositoryDeletesMergedBranches: () => false,
            mergeCommitMessage: () => expect.fail('the merged recovery path should not run'),
            merge: () => expect.fail('merge should not run after the final snapshot is already merged'),
            retarget: (number, baseBranch) => {
                retargets.push({ number, base: baseBranch });
                dependentAfter = { ...dependentAfter, baseRefName: baseBranch };
            },
            deliveryReceipts: () => (receipt === undefined ? [] : [receipt]),
            deliveryReceiptProof: () => deliveryReceiptProof(receipt === undefined ? [] : [receipt]),
            addDeliveryReceipt: (_number, body) => {
                receiptBody = body;
                receipt = deliveryReceiptComment(body);
                return receipt;
            },
            readDeliveryReceiptAuthority: () => persistedReceiptAuthority,
            writeDeliveryReceiptAuthority: (_number, authority) => {
                persistedReceiptAuthority = authority;
            },
            clearDeliveryReceiptAuthority: () => {
                persistedReceiptAuthority = undefined;
            },
            log: (message) => {
                logs.push(message);
            },
        };

        deliverPullRequest(2495, port, tracker, undefined, {
            head: initial.headRefOid,
            tested: [
                {
                    action: 'Inspect the stack',
                    observed: 'The dependent PR targets the approved branch',
                    outcome: 'passed',
                },
            ],
            untested: [],
        });

        expect(receiptBody).toContain(`head: ${initial.headRefOid}`);
        expect(receiptBody).toContain(
            'Tested Inspect the stack — Observed The dependent PR targets the approved branch'
        );
        expect(retargets).toEqual([{ number: 2601, base: 'main' }]);
        expect(trackerCompletions).toEqual([2406]);
        expect(logs).toEqual([
            'review size: 1 file(s), +2/-1',
            'PR #2495 became merged during delivery; repaired 1 dependent(s)',
        ]);
    });

    it('defines the trusted pnpm commands as direct node invocations', () => {
        const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')) as {
            scripts: Record<string, string>;
        };
        expect(pkg.scripts['lane:open']).toBe('node scripts/openLane.ts');
        expect(pkg.scripts['lane:publish']).toBe('node scripts/trustedGithubWriteBootstrap.ts lane:publish');
        expect(pkg.scripts['lane:sync-parent']).toBe('node scripts/trustedGithubWriteBootstrap.ts lane:sync-parent');
        expect(pkg.scripts['review:prepare']).toBe('node scripts/prepareReviewEntry.ts');
        expect(pkg.scripts['review:accept']).toBe('node scripts/trustedGithubWriteBootstrap.ts review:accept');
        expect(pkg.scripts['review:publish']).toBe('node scripts/trustedGithubWriteBootstrap.ts review:publish');
        expect(pkg.scripts['review:accept']).toBe('node scripts/trustedGithubWriteBootstrap.ts review:accept');
        expect(pkg.scripts['review:publish:recover']).toBe(
            'node scripts/trustedGithubWriteBootstrap.ts review:publish:recover'
        );
        expect(pkg.scripts['review:repair']).toBe('node scripts/trustedGithubWriteBootstrap.ts review:repair');
        expect(pkg.scripts['review:confirm']).toBe('node scripts/trustedGithubWriteBootstrap.ts review:confirm');
        expect(pkg.scripts['review:resolve']).toBe('node scripts/trustedGithubWriteBootstrap.ts review:resolve');
        expect(pkg.scripts['review:shadow-status']).toBe(
            'node scripts/trustedGithubWriteBootstrap.ts review:shadow-status'
        );
        expect(pkg.scripts['ruleset:harden']).toBe('node scripts/trustedGithubWriteBootstrap.ts ruleset:harden');
        expect(pkg.scripts['review:resolve:recover']).toBeUndefined();
        expect(pkg.scripts['deliver:recover-lock']).toBeUndefined();
        expect(pkg.scripts['pr:supersede']).toBe('node scripts/trustedGithubWriteBootstrap.ts pr:supersede');
        expect(pkg.scripts['pr:retire']).toBe('node scripts/trustedGithubWriteBootstrap.ts pr:retire');
        expect(pkg.scripts['branch:prune']).toBe('node scripts/trustedGithubWriteBootstrap.ts branch:prune');
        expect(pkg.scripts['release:cut']).toBe('node scripts/trustedGithubWriteBootstrap.ts release:cut');
        expect(pkg.scripts['issue:reconcile']).toBe('node scripts/trustedGithubWriteBootstrap.ts issue:reconcile');
        expect(pkg.scripts['issue:claim']).toBe('node scripts/trustedGithubWriteBootstrap.ts issue:claim');
        expect(pkg.scripts['issue:release']).toBe('node scripts/trustedGithubWriteBootstrap.ts issue:release');
        expect(pkg.scripts['issue:migrate-status']).toBe(
            'node scripts/trustedGithubWriteBootstrap.ts issue:migrate-status'
        );
        expect(pkg.scripts['lane:remove']).toBe('node scripts/removeLane.ts');
        expect(pkg.scripts['lane:cleanup']).toBe('node scripts/cleanupLanesCli.ts');
        expect(pkg.scripts['lane:cleanup:install']).toBe('node scripts/installCleanupLanes.ts');
        expect(pkg.scripts.deliver).toBe('node scripts/trustedGithubWriteBootstrap.ts deliver');
    });

    it('ignores role credential files and review bundles', () => {
        const gitignore = readFileSync(join(import.meta.dirname, '../../.gitignore'), 'utf8');
        expect(gitignore).toContain('.env.*');
        expect(gitignore).toContain('.agents/review-bundles/');
    });

    it('keeps the required Gate summary stable and validates selected job outcomes', () => {
        const { document, workflow } = healthGateWorkflow();
        expect(document.errors).toEqual([]);
        const events = workflowRecordAt(workflow, 'on');
        expect(Object.hasOwn(events, 'pull_request')).toBe(true);
        expect(Object.hasOwn(events, 'pull_request_review')).toBe(false);

        const concurrency = workflowRecordAt(workflow, 'concurrency');
        expect(concurrency.group).toBe(PULL_REQUEST_CONCURRENCY_GROUP);
        expect(concurrency['cancel-in-progress']).toBe(true);
        const validation = validationWorkflow();
        expect(Object.keys(workflowRecordAt(validation, 'on'))).toEqual(['workflow_call']);
        expect(
            workflowRecordAt(workflowRecordAt(workflowRecordAt(validation, 'on'), 'workflow_call'), 'inputs')
        ).not.toHaveProperty('browser');
        expect(Object.hasOwn(workflowJob(validation, 'decide'), 'if')).toBe(false);

        const gate = stableRequiredGateSummary(workflow);
        const eventDependentGate = structuredClone(workflow);
        workflowJob(eventDependentGate, 'gate').name =
            "${{ github.event_name == 'workflow_dispatch' && 'Gate' || 'Gate' }}";
        expect(() => stableRequiredGateSummary(eventDependentGate)).toThrow(
            'workflow job check names must be event-independent'
        );
        const renamedGate = structuredClone(workflow);
        workflowJob(renamedGate, 'gate').name = 'Health summary';
        expect(() => stableRequiredGateSummary(renamedGate)).toThrow(
            'the gate job must emit the stable Gate summary check name'
        );
        const duplicateGate = structuredClone(workflow);
        workflowJob(duplicateGate, 'validation').name = GATE_SUMMARY_NAME;
        expect(() => stableRequiredGateSummary(duplicateGate)).toThrow(
            'only the gate job may emit the stable Gate summary check name'
        );
        expect(gate.if).toBe(REQUIRED_GATE_CONDITION);
        expect(workflowArrayAt(gate, 'needs')).toEqual(['scope', 'validation']);
        const gateStep = workflowStep(gate, 'Require selected checks to succeed');
        expect(gateStep.if).toBe(REQUIRED_GATE_CONDITION);
        expect(workflowRecordAt(gateStep, 'env')).toEqual({
            RESULTS: '${{ toJSON(needs) }}',
            DRAFT: '${{ github.event.pull_request.draft }}',
        });
        expect(gateStep.run).not.toContain('E2E');
        expect(gateStep.run).not.toContain('e2e-build');
        expect(gateStep.run).toContain('.scope.result == "success"');
        expect(gateStep.run).toContain('.validation.result == "success"');
        expect(gateStep.run).not.toContain('affected');
        expect(gateStep.run).not.toMatch(/codeql/i);
    });

    it('runs full CodeQL only in the nightly lane', () => {
        const source = readFileSync(join(import.meta.dirname, '../../.github/workflows/nightly.yml'), 'utf8');
        const document = parseDocument(source);
        expect(document.errors).toEqual([]);
        const workflow = asWorkflowRecord(document.toJS(), 'nightly workflow');
        const events = workflowRecordAt(workflow, 'on');
        expect(Object.hasOwn(events, 'schedule')).toBe(true);
        expect(Object.hasOwn(events, 'workflow_dispatch')).toBe(true);
        expect(Object.hasOwn(events, 'pull_request')).toBe(false);
        expect(Object.hasOwn(events, 'pull_request_target')).toBe(false);

        const codeql = workflowJob(workflow, 'codeql');
        expect(codeql.if).toBe(CODEQL_CONDITION);
        expect(workflowRecordAt(codeql, 'permissions')).toEqual({
            contents: 'read',
            'security-events': 'write',
            actions: 'read',
        });
        expect(Object.hasOwn(workflowStep(codeql, 'Checkout'), 'if')).toBe(false);

        const analyze = workflowStep(codeql, 'Analyse');
        expect(analyze.uses).toBe('github/codeql-action/analyze@33d7b85da1a04171e211befe2c739303b9a4c066');
        expect(Object.hasOwn(analyze, 'with')).toBe(false);
    });

    /**
     * `lane:publish` opens the pull request and `deliver` merges it, and a base the two disagree
     * about is a squash onto a branch nobody reviewed against. Neither may carry its own literal.
     */
    it('defaults publication and requires delivery against the one trunk constant', () => {
        const identity = readFileSync(join(import.meta.dirname, '../githubAppIdentity.ts'), 'utf8');
        expect(identity).toMatch(/export const REQUIRED_BASE_BRANCH = 'main';/);
        const publish = readFileSync(join(import.meta.dirname, '../publishLane.ts'), 'utf8');
        expect(publish).toMatch(/'--base',\s+base \?\? REQUIRED_BASE_BRANCH,/);
        const deliver = readFileSync(join(import.meta.dirname, '../deliverPullRequest.ts'), 'utf8');
        expect(deliver).toMatch(/baseRefName !== REQUIRED_BASE_BRANCH/);
    });

    it('does not spawn a language-model CLI from the trusted scripts', () => {
        const files = [
            'openLane.ts',
            'publishLane.ts',
            'pullRequestReadiness.ts',
            'prepareReview.ts',
            'publishReview.ts',
            'recoverPublishReviewLock.ts',
            'reviewPublicationReceiptAdoption.ts',
            'reviewCommentDiffPreflight.ts',
            'reviewDocumentParser.ts',
            'reviewerModelDiversity.ts',
            'reviewPublicationRecoveryReceipt.ts',
            'reviewPublicationRemoteInspection.ts',
            'reviewPublicationBinding.ts',
            'deliverPullRequest.ts',
            'pullRequestMutationLock.ts',
            'removeLane.ts',
            'cleanupLanes.ts',
            'cleanupLanesCli.ts',
            'installCleanupLanes.ts',
            'laneActivity.ts',
            'laneOperationProbe.ts',
            'laneRemovalOwnership.ts',
            'laneRemovalOwnershipStore.ts',
            'resolveThread.ts',
            'recoverDeliveryLock.ts',
            'deliveryLockLegacyIncidents.ts',
            'deliveryRemoteInspection.ts',
            'supersedePullRequest.ts',
            'reconcileTrackerIssue.ts',
            'trackerIssueReconciliation.ts',
            'trustedGithubWriteBootstrap.ts',
            'githubAppIdentity.ts',
        ];
        for (const file of files) {
            const source = readFileSync(join(import.meta.dirname, '..', file), 'utf8');
            expect(source).not.toMatch(/spawnSync\(\s*['"]claude/);
            expect(source).not.toMatch(/spawnSync\(\s*['"]codex/);
            expect(source).not.toMatch(/spawnSync\(\s*['"]cursor/);
        }
    });

    it('routes mutation commands through a self-contained trusted-source bootstrap', async () => {
        const path = join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts');
        expect(existsSync(path)).toBe(true);
        const source = readFileSync(path, 'utf8');
        expect(source).not.toMatch(/^import .*from ['"]\./m);

        const paths = trustedDependencyPaths('deliver');
        expect(paths).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/deliverPullRequest.ts',
            'scripts/deliveryReviewAuthorization.ts',
            'scripts/deliverCliArgs.ts',
            'scripts/uniqueKeyJson.ts',
            'scripts/deliveryReceipt.ts',
            'scripts/deliverGithubRest.ts',
            'scripts/deliverLedgerMeasurement.ts',
            'scripts/deliverLedgerMeasurementShell.ts',
            'scripts/canonicalRecord.ts',
            'scripts/cleanupLaneBookkeeping.ts',
            'scripts/cleanupLanes.ts',
            'scripts/customLanePath.ts',
            'scripts/deliveryGit.ts',
            'scripts/deliveryLockLegacyIncidents.ts',
            'scripts/deliveryRemoteInspection.ts',
            'scripts/e2eServerIdentity.ts',
            'scripts/evidenceSafety.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/guardRecoveryProof.ts',
            'scripts/isolatedGitTransport.ts',
            'scripts/laneActivity.ts',
            'scripts/laneOperationProbe.ts',
            'scripts/laneRemovalFetch.ts',
            'scripts/laneRemovalOwnership.ts',
            'scripts/laneRemovalOwnershipStore.ts',
            'scripts/lintLedgerCrossing.ts',
            'scripts/pnpmModulesPreflight.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
            'scripts/processSnapshot.ts',
            'scripts/pullRequestMutationLock.ts',
            'scripts/pullRequestReviewState.ts',
            'scripts/reconcileTrackerIssue.ts',
            'scripts/recoverDeliveryLock.ts',
            'scripts/removeLane.ts',
            'scripts/resourceGuard.ts',
            'scripts/resourceGuardAdmissionRoot.ts',
            'scripts/resourceGuardBudgets.ts',
            'scripts/resourceGuardCgroup.ts',
            'scripts/resourceGuardDarwinFileProof.ts',
            'scripts/resourceGuardDisk.ts',
            'scripts/resourceGuardE2eStop.ts',
            'scripts/resourceGuardLintRecovery.ts',
            'scripts/resourceGuardLsofCensus.ts',
            'scripts/resourceGuardLsofDiagnostics.ts',
            'scripts/resourceGuardLsofRefusals.ts',
            'scripts/resourceGuardProcessStart.ts',
            'scripts/resourceGuardProcessTree.ts',
            'scripts/resourceGuardProofReasons.ts',
            'scripts/resourceGuardStorage.ts',
            'scripts/resourceGuardStorageCursor.ts',
            'scripts/resourceGuardStorageProcessProof.ts',
            'scripts/resourceGuardWaiterQueue.ts',
            'scripts/reviewBundleLocator.ts',
            'scripts/reviewPolicyMarker.ts',
            'scripts/reviewDiffSummary.ts',
            'scripts/reviewDossier.ts',
            'scripts/reviewGeneralDossier.ts',
            'scripts/reviewDossierBindings.ts',
            'scripts/reviewDossierChain.ts',
            'scripts/reviewDossierReassessed.ts',
            'scripts/reviewDossierViews.ts',
            'scripts/reviewRiskPolicy.ts',
            'scripts/savedProjectStatePaths.ts',
            'scripts/supersessionReceipt.ts',
            'scripts/trackerIssueReconciliation.ts',
            'scripts/wasm-artifacts.ts',
            'scripts/wasmToolchainPins.ts',
            'scripts/workspaceManifestFingerprint.ts',
        ]);
        expect(trustedDependencyPaths('review:resolve')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/resolveThread.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
        ]);
        expect(trustedDependencyPaths('review:publish:recover')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/recoverPublishReviewLock.ts',
            'scripts/reviewPublicationRecoveryDocument.ts',
            'scripts/reviewPublicationReceiptAdoption.ts',
            'scripts/reviewPublicationRecoveryBinding.ts',
            'scripts/reconstructReviewRounds.ts',
            'scripts/reviewRepair.ts',
            'scripts/reviewRoundEscalation.ts',
            'scripts/publishReview.ts',
            'scripts/reviewAfterApproval.ts',
            'scripts/reviewPublicationShellPort.ts',
            'scripts/reviewPublicationEscalation.ts',
            'scripts/pullRequestReviewState.ts',
            'scripts/reviewCommentDiffPreflight.ts',
            'scripts/reviewDocumentParser.ts',
            'scripts/reviewDossier.ts',
            'scripts/reviewGeneralDossier.ts',
            'scripts/reviewDossierBindings.ts',
            'scripts/reviewDossierReassessed.ts',
            'scripts/reviewDossierChain.ts',
            'scripts/evidenceSafety.ts',
            'scripts/canonicalRecord.ts',
            'scripts/reviewDossierPublication.ts',
            'scripts/reviewStructuralAdmission.ts',
            'scripts/reviewDossierViews.ts',
            'scripts/reviewerModelDiversity.ts',
            'scripts/reviewRiskPolicy.ts',
            'scripts/savedProjectStatePaths.ts',
            'scripts/reviewPublicationLegacyIncidents.ts',
            'scripts/reviewPublicationRecoveryReceipt.ts',
            'scripts/reviewPublicationRemoteInspection.ts',
            'scripts/reviewPublicationBinding.ts',
            'scripts/reviewFreshAdmission.ts',
            'scripts/reviewGeneralPublication.ts',
            'scripts/prepareReview.ts',
            'scripts/reviewBundleLocator.ts',
            'scripts/pullRequestMutationLock.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/isolatedGitTransport.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
            ...approvalSources,
        ]);
        // A lane holding a different copy of any executed script — mutated, or
        // simply older than main — still delivers, and still runs main's code.
        // Every source handed to the snapshot comes from the pinned origin
        // commit, and the port exposes no way to read the lane's copy at all.
        // This says nothing about the loader itself, which `package.json`
        // resolves from the working tree and no snapshot imports.
        let executedSources: ReadonlyMap<string, string> | undefined;
        const exitCode = await runTrustedGithubWriteCommand('deliver', ['42'], {
            resolveOriginMain: () => 'trusted-sha',
            readOriginSource: (commit, candidate) => {
                expect(commit).toBe('trusted-sha');
                return `origin:${candidate}`;
            },
            executeSnapshot: async (_command, _args, snapshot) => {
                executedSources = snapshot.sources;
                return 0;
            },
        });

        expect(exitCode).toBe(0);
        expect([...(executedSources ?? new Map())]).toEqual(paths.map((path) => [path, `origin:${path}`]));

        let executedUncheckedDependency = false;
        await expect(
            runTrustedGithubWriteCommand('deliver', ['42'], {
                resolveOriginMain: () => 'trusted-sha',
                readOriginSource: (_commit, candidate) =>
                    candidate === 'scripts/deliverPullRequest.ts' ? "import './unchecked.ts';" : 'trusted',
                executeSnapshot: async () => {
                    executedUncheckedDependency = true;
                    return 0;
                },
            })
        ).rejects.toThrow(/imports unchecked local dependency scripts\/unchecked\.ts/);
        expect(executedUncheckedDependency).toBe(false);
    });

    it('accepts the real deliver trusted-source closure instead of placeholder bytes', async () => {
        const repositoryRoot = join(import.meta.dirname, '../..');
        const deliverPaths = trustedDependencyPaths('deliver');
        let executedSources: ReadonlyMap<string, string> | undefined;

        const exitCode = await runTrustedGithubWriteCommand('deliver', ['42'], {
            resolveOriginMain: () => 'trusted-sha',
            readOriginSource: (_commit, candidate) => {
                if (candidate.startsWith('scripts/')) {
                    return readFileSync(join(import.meta.dirname, '..', candidate.slice('scripts/'.length)), 'utf8');
                }
                return readFileSync(join(repositoryRoot, candidate), 'utf8');
            },
            executeSnapshot: async (_command, _args, snapshot) => {
                executedSources = snapshot.sources;
                return 0;
            },
        });

        expect(exitCode).toBe(0);
        expect(executedSources).toEqual(
            new Map(
                deliverPaths.map((path) => {
                    const absolutePath = path.startsWith('scripts/')
                        ? join(import.meta.dirname, '..', path.slice('scripts/'.length))
                        : join(repositoryRoot, path);
                    return [path, readFileSync(absolutePath, 'utf8')];
                })
            )
        );
    });

    describe('mutation-command source closures', () => {
        const cases = [
            {
                command: 'deliver' as const,
                entry: 'scripts/deliverPullRequest.ts',
                required: 'scripts/deliveryRemoteInspection.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/deliverPullRequest.ts',
                    'scripts/deliveryReviewAuthorization.ts',
                    'scripts/deliverCliArgs.ts',
                    'scripts/uniqueKeyJson.ts',
                    'scripts/deliveryReceipt.ts',
                    'scripts/deliverGithubRest.ts',
                    'scripts/deliverLedgerMeasurement.ts',
                    'scripts/deliverLedgerMeasurementShell.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/cleanupLaneBookkeeping.ts',
                    'scripts/cleanupLanes.ts',
                    'scripts/customLanePath.ts',
                    'scripts/deliveryGit.ts',
                    'scripts/deliveryLockLegacyIncidents.ts',
                    'scripts/deliveryRemoteInspection.ts',
                    'scripts/e2eServerIdentity.ts',
                    'scripts/evidenceSafety.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/guardRecoveryProof.ts',
                    'scripts/isolatedGitTransport.ts',
                    'scripts/laneActivity.ts',
                    'scripts/laneOperationProbe.ts',
                    'scripts/laneRemovalFetch.ts',
                    'scripts/laneRemovalOwnership.ts',
                    'scripts/laneRemovalOwnershipStore.ts',
                    'scripts/lintLedgerCrossing.ts',
                    'scripts/pnpmModulesPreflight.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                    'scripts/processSnapshot.ts',
                    'scripts/pullRequestMutationLock.ts',
                    'scripts/pullRequestReviewState.ts',
                    'scripts/reconcileTrackerIssue.ts',
                    'scripts/recoverDeliveryLock.ts',
                    'scripts/removeLane.ts',
                    'scripts/resourceGuard.ts',
                    'scripts/resourceGuardAdmissionRoot.ts',
                    'scripts/resourceGuardBudgets.ts',
                    'scripts/resourceGuardCgroup.ts',
                    'scripts/resourceGuardDarwinFileProof.ts',
                    'scripts/resourceGuardDisk.ts',
                    'scripts/resourceGuardE2eStop.ts',
                    'scripts/resourceGuardLintRecovery.ts',
                    'scripts/resourceGuardLsofCensus.ts',
                    'scripts/resourceGuardLsofDiagnostics.ts',
                    'scripts/resourceGuardLsofRefusals.ts',
                    'scripts/resourceGuardProcessStart.ts',
                    'scripts/resourceGuardProcessTree.ts',
                    'scripts/resourceGuardProofReasons.ts',
                    'scripts/resourceGuardStorage.ts',
                    'scripts/resourceGuardStorageCursor.ts',
                    'scripts/resourceGuardStorageProcessProof.ts',
                    'scripts/resourceGuardWaiterQueue.ts',
                    'scripts/reviewBundleLocator.ts',
                    'scripts/reviewPolicyMarker.ts',
                    'scripts/reviewDiffSummary.ts',
                    'scripts/reviewDossier.ts',
                    'scripts/reviewGeneralDossier.ts',
                    'scripts/reviewDossierBindings.ts',
                    'scripts/reviewDossierChain.ts',
                    'scripts/reviewDossierReassessed.ts',
                    'scripts/reviewDossierViews.ts',
                    'scripts/reviewRiskPolicy.ts',
                    'scripts/savedProjectStatePaths.ts',
                    'scripts/supersessionReceipt.ts',
                    'scripts/trackerIssueReconciliation.ts',
                    'scripts/wasm-artifacts.ts',
                    'scripts/wasmToolchainPins.ts',
                    'scripts/workspaceManifestFingerprint.ts',
                ],
            },
            {
                command: 'review:accept' as const,
                entry: 'scripts/acceptReview.ts',
                required: 'scripts/pullRequestMutationLock.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/acceptReview.ts',
                    'scripts/reconstructReviewRounds.ts',
                    'scripts/reviewRepair.ts',
                    'scripts/reviewRoundEscalation.ts',
                    'scripts/publishReview.ts',
                    'scripts/reviewAfterApproval.ts',
                    'scripts/reviewPublicationShellPort.ts',
                    'scripts/reviewPublicationEscalation.ts',
                    'scripts/pullRequestReviewState.ts',
                    'scripts/reviewCommentDiffPreflight.ts',
                    'scripts/reviewDocumentParser.ts',
                    'scripts/reviewDossier.ts',
                    'scripts/reviewGeneralDossier.ts',
                    'scripts/reviewDossierBindings.ts',
                    'scripts/reviewDossierReassessed.ts',
                    'scripts/reviewDossierChain.ts',
                    'scripts/evidenceSafety.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/reviewDossierPublication.ts',
                    'scripts/reviewStructuralAdmission.ts',
                    'scripts/reviewDossierViews.ts',
                    'scripts/reviewerModelDiversity.ts',
                    'scripts/reviewRiskPolicy.ts',
                    'scripts/savedProjectStatePaths.ts',
                    'scripts/reviewPublicationRemoteInspection.ts',
                    'scripts/reviewPublicationBinding.ts',
                    'scripts/reviewFreshAdmission.ts',
                    'scripts/reviewGeneralPublication.ts',
                    'scripts/prepareReview.ts',
                    'scripts/reviewBundleLocator.ts',
                    'scripts/pullRequestMutationLock.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/isolatedGitTransport.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                    ...approvalSources,
                ],
            },
            {
                command: 'review:publish' as const,
                entry: 'scripts/publishReview.ts',
                required: 'scripts/pullRequestMutationLock.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/publishReview.ts',
                    'scripts/reviewAfterApproval.ts',
                    'scripts/reviewPublicationShellPort.ts',
                    'scripts/reviewPublicationEscalation.ts',
                    'scripts/reconstructReviewRounds.ts',
                    'scripts/reviewRepair.ts',
                    'scripts/reviewRoundEscalation.ts',
                    'scripts/pullRequestReviewState.ts',
                    'scripts/reviewCommentDiffPreflight.ts',
                    'scripts/reviewDocumentParser.ts',
                    'scripts/reviewDossier.ts',
                    'scripts/reviewGeneralDossier.ts',
                    'scripts/reviewDossierBindings.ts',
                    'scripts/reviewDossierReassessed.ts',
                    'scripts/reviewDossierChain.ts',
                    'scripts/evidenceSafety.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/reviewDossierPublication.ts',
                    'scripts/reviewStructuralAdmission.ts',
                    'scripts/reviewDossierViews.ts',
                    'scripts/reviewerModelDiversity.ts',
                    'scripts/reviewRiskPolicy.ts',
                    'scripts/savedProjectStatePaths.ts',
                    'scripts/reviewPublicationRemoteInspection.ts',
                    'scripts/reviewPublicationBinding.ts',
                    'scripts/reviewFreshAdmission.ts',
                    'scripts/reviewGeneralPublication.ts',
                    'scripts/prepareReview.ts',
                    'scripts/reviewBundleLocator.ts',
                    'scripts/pullRequestMutationLock.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/isolatedGitTransport.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                    ...approvalSources,
                ],
            },
            {
                command: 'review:publish:recover' as const,
                entry: 'scripts/recoverPublishReviewLock.ts',
                required: 'scripts/reviewPublicationReceiptAdoption.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/recoverPublishReviewLock.ts',
                    'scripts/reviewPublicationRecoveryDocument.ts',
                    'scripts/reviewPublicationReceiptAdoption.ts',
                    'scripts/reviewPublicationRecoveryBinding.ts',
                    'scripts/reconstructReviewRounds.ts',
                    'scripts/reviewRepair.ts',
                    'scripts/reviewRoundEscalation.ts',
                    'scripts/publishReview.ts',
                    'scripts/reviewAfterApproval.ts',
                    'scripts/reviewPublicationShellPort.ts',
                    'scripts/reviewPublicationEscalation.ts',
                    'scripts/pullRequestReviewState.ts',
                    'scripts/reviewCommentDiffPreflight.ts',
                    'scripts/reviewDocumentParser.ts',
                    'scripts/reviewDossier.ts',
                    'scripts/reviewGeneralDossier.ts',
                    'scripts/reviewDossierBindings.ts',
                    'scripts/reviewDossierReassessed.ts',
                    'scripts/reviewDossierChain.ts',
                    'scripts/evidenceSafety.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/reviewDossierPublication.ts',
                    'scripts/reviewStructuralAdmission.ts',
                    'scripts/reviewDossierViews.ts',
                    'scripts/reviewerModelDiversity.ts',
                    'scripts/reviewRiskPolicy.ts',
                    'scripts/savedProjectStatePaths.ts',
                    'scripts/reviewPublicationLegacyIncidents.ts',
                    'scripts/reviewPublicationRecoveryReceipt.ts',
                    'scripts/reviewPublicationRemoteInspection.ts',
                    'scripts/reviewPublicationBinding.ts',
                    'scripts/reviewFreshAdmission.ts',
                    'scripts/reviewGeneralPublication.ts',
                    'scripts/prepareReview.ts',
                    'scripts/reviewBundleLocator.ts',
                    'scripts/pullRequestMutationLock.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/isolatedGitTransport.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                    ...approvalSources,
                ],
            },
            {
                command: 'review:repair' as const,
                entry: 'scripts/repairReviewFinding.ts',
                required: 'scripts/gitAncestry.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/repairReviewFinding.ts',
                    'scripts/gitAncestry.ts',
                    'scripts/reconstructReviewRounds.ts',
                    'scripts/reviewBundleLocator.ts',
                    'scripts/reviewDossierViews.ts',
                    'scripts/reviewRoundEscalation.ts',
                    'scripts/reviewRepair.ts',
                    'scripts/reviewDossier.ts',
                    'scripts/reviewGeneralDossier.ts',
                    'scripts/reviewDossierBindings.ts',
                    'scripts/reviewDossierReassessed.ts',
                    'scripts/reviewDossierChain.ts',
                    'scripts/evidenceSafety.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/reviewRiskPolicy.ts',
                    'scripts/savedProjectStatePaths.ts',
                    'scripts/reviewDiffSummary.ts',
                    'scripts/wasm-artifacts.ts',
                    'scripts/wasmToolchainPins.ts',
                    'scripts/workspaceManifestFingerprint.ts',
                    'scripts/pullRequestMutationLock.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'review:confirm' as const,
                entry: 'scripts/confirmReviewRepairs.ts',
                required: 'scripts/pullRequestMutationLock.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/confirmReviewRepairs.ts',
                    'scripts/reviewRepair.ts',
                    'scripts/evidenceSafety.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/pullRequestMutationLock.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'review:resolve' as const,
                entry: 'scripts/resolveThread.ts',
                required: 'scripts/prContract.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/resolveThread.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'review:shadow-status' as const,
                entry: 'scripts/reviewShadowStatus.ts',
                required: 'scripts/githubAppIdentity.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/reviewShadowStatus.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'ruleset:harden' as const,
                entry: 'scripts/rulesetHardening.ts',
                required: 'scripts/canonicalRecord.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/rulesetHardening.ts',
                    'scripts/canonicalRecord.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'lane:sync-parent' as const,
                entry: 'scripts/syncParentLane.ts',
                required: 'scripts/stackedLanes.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/syncParentLane.ts',
                    'scripts/syncParentFailureAccounting.ts',
                    'scripts/syncParentFailureManifest.ts',
                    'scripts/publishLane.ts',
                    'scripts/pullRequestReadiness.ts',
                    'scripts/sharedGitConfig.ts',
                    'scripts/customLanePath.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/isolatedGitTransport.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                    'scripts/testInstructions.ts',
                    'scripts/testInstructionVocabulary.ts',
                    ...stackSummarySources,
                ],
            },
            {
                command: 'issue:claim' as const,
                entry: 'scripts/claimTrackerIssue.ts',
                required: 'scripts/githubAppIdentity.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/claimTrackerIssue.ts',
                    'scripts/issueStatus.ts',
                    'scripts/reconcileTrackerIssue.ts',
                    'scripts/trackerIssueReconciliation.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'issue:release' as const,
                entry: 'scripts/releaseTrackerIssue.ts',
                required: 'scripts/issueStatus.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/releaseTrackerIssue.ts',
                    'scripts/issueStatus.ts',
                    'scripts/claimTrackerIssue.ts',
                    'scripts/reconcileTrackerIssue.ts',
                    'scripts/trackerIssueReconciliation.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
            {
                command: 'issue:migrate-status' as const,
                entry: 'scripts/migrateTrackerStatus.ts',
                required: 'scripts/trackerStatusMigration.ts',
                expected: [
                    'scripts/trustedGithubWriteBootstrap.ts',
                    'scripts/migrateTrackerStatus.ts',
                    'scripts/migrateTrackerStatusArgs.ts',
                    'scripts/trackerActiveClaimMigration.ts',
                    'scripts/trackerStatusMigrationGh.ts',
                    'scripts/trackerStatusMigration.ts',
                    'scripts/trackerStatusResumeApply.ts',
                    'scripts/issueStatus.ts',
                    'scripts/claimTrackerIssue.ts',
                    'scripts/reconcileTrackerIssue.ts',
                    'scripts/trackerIssueReconciliation.ts',
                    'scripts/githubAppIdentity.ts',
                    'scripts/tokenBearingChildPlacement.ts',
                    'scripts/prContract.ts',
                    'scripts/guardFailureReceipt.ts',
                ],
            },
        ];

        it.each(cases)(
            'pins the complete and exact $command source closure',
            { timeout: 30_000 },
            async ({ command, entry, required, expected }) => {
                const repositoryRoot = join(import.meta.dirname, '..', '..');
                const paths = trustedDependencyPaths(command);
                expect(paths).toEqual(expected);
                const sources = new Map(paths.map((path) => [path, readFileSync(join(repositoryRoot, path), 'utf8')]));
                expect(() => assertTrustedSourceGraph(command, sources)).not.toThrow();
                await expect(
                    executeTrustedSnapshot(command, ['--help'], { commit: 'pinned-sha', sources })
                ).resolves.toBe(0);

                const incomplete = new Map(sources);
                incomplete.delete(required);
                expect(() => assertTrustedSourceGraph(command, incomplete)).toThrow(
                    `trusted snapshot is missing ${required}`
                );

                const extra = new Map(sources).set('scripts/unexpected.ts', 'export {};');
                expect(() => assertTrustedSourceGraph(command, extra)).toThrow(
                    'trusted snapshot contains unexpected source scripts/unexpected.ts'
                );

                const unresolvable = new Map(sources);
                unresolvable.set(entry, `${sources.get(entry) ?? ''}\nimport './unchecked.ts';\n`);
                expect(() => assertTrustedSourceGraph(command, unresolvable)).toThrow(
                    `${entry} imports unchecked local dependency scripts/unchecked.ts`
                );
            }
        );
    });

    /**
     * The graph check above only proves the declared set is closed under imports — it walks the
     * declared sources and refuses a missing or unexpected one — so it cannot see a source the graph
     * declares but the command never reaches, nor one the command reaches but the graph omits. This
     * check computes each command's static local-import closure (type-only edges included) from its
     * runtime entry with the same import scan, and requires the declared set to equal exactly that
     * closure plus the loader's own static closure. A source copied into the graph without a real
     * import, or dropped from it while still imported, reddens.
     */
    // Reads every trusted command's whole closure synchronously, which slow runners stretch past
    // the 5 s default without any change in behaviour.
    it(
        'declares exactly each command static local import closure, so over- and under-declaration redden',
        { timeout: 30_000 },
        () => {
            const readSource = readRepositorySource();
            for (const command of Object.keys(trustedDependencyGraphs) as TrustedGithubWriteCommand[]) {
                assertDeclaredClosure(command, trustedDependencyGraphs[command], readSource);
            }
        }
    );

    /**
     * The entry the closure is walked from must come from the runtime's own command table, never from
     * the declared array itself: `declared[1]` is part of the value under test, so a declaration whose
     * entry is swapped for another declared path — type-valid, the same set — would pass every check
     * while the command dies with `ERR_MODULE_NOT_FOUND` mid-delivery. A same-set permutation leaves
     * the entry-position assertion as the only thing that can fail, so removing it reddens this case.
     */
    it('refuses a declaration whose entry is not the command runtime entry', () => {
        const readSource = readRepositorySource();
        const declared = [...trustedDependencyGraphs.deliver];
        const entry = declared[1]!;
        const neighbour = declared[2]!;
        declared[1] = neighbour;
        declared[2] = entry;

        expect(() => assertDeclaredClosure('deliver', declared, readSource)).toThrow(/declared entry/);
    });

    /**
     * The loader must sit at `declared[0]`, not merely be present: the set comparison cannot see
     * order, so a declaration that buries the loader still satisfies it. Swapping the loader out of
     * position zero keeps the set identical, so only the loader-position assertion can fail.
     */
    it('refuses a declaration that does not start with the loader', () => {
        const readSource = readRepositorySource();
        const declared = [...trustedDependencyGraphs.deliver];
        const loader = declared[0]!;
        const neighbour = declared[2]!;
        declared[0] = neighbour;
        declared[2] = loader;

        expect(() => assertDeclaredClosure('deliver', declared, readSource)).toThrow(/declared loader/);
    });

    /**
     * The static closure is a deliberate superset of the executed graph: `import type` and
     * `export type ... from` edges are counted even though Node's type stripping erases them, because
     * the same union feeds the governance risk classification and must not shrink. This pins that
     * over-approximation so a future scanner that dropped type-only edges would redden.
     */
    it('includes type-only import edges in the static closure', () => {
        const readSource = (path: string): string | undefined => {
            const fixtures: Record<string, string> = {
                'scripts/entry.ts':
                    "import type { A } from './typeOnly.ts';\nexport type { B } from './reExported.ts';",
                'scripts/typeOnly.ts': 'export type A = string;',
                'scripts/reExported.ts': 'export type B = number;',
            };
            return fixtures[path];
        };

        expect([...trustedLocalImportClosure('scripts/entry.ts', readSource)].sort()).toEqual([
            'scripts/entry.ts',
            'scripts/reExported.ts',
            'scripts/typeOnly.ts',
        ]);
    });

    /**
     * The declared set must include the loader's whole static closure, not just the loader file. On
     * this tree the loader imports only `prContract.ts`, which every command already declares, so
     * pinning `{BOOTSTRAP_PATH}` and pinning `closure(BOOTSTRAP_PATH)` are indistinguishable. A
     * synthetic loader whose closure adds a path no command reaches breaks the tie: the declared set
     * must grow to include that path, or the closure assertion refuses.
     */
    it('pins the loader own static closure to the declared set, not just the loader file', () => {
        const realRead = readRepositorySource();
        const loader = readFileSync(join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'utf8');
        const syntheticLoader = `${loader}\nimport './loaderOnlyLocal.ts';\n`;
        const readSource = (path: string): string | undefined => {
            if (path === BOOTSTRAP_PATH) {
                return syntheticLoader;
            }
            if (path === 'scripts/loaderOnlyLocal.ts') {
                return 'export {};\n';
            }
            return realRead(path);
        };

        expect(() => assertDeclaredClosure('deliver', trustedDependencyGraphs.deliver, readSource)).toThrow(
            /declared closure/
        );
    });

    /**
     * The loader's static local imports must resolve inside the declared snapshot exactly like every
     * other source's: a local import the snapshot cannot satisfy would die mid-delivery with
     * `ERR_MODULE_NOT_FOUND` the moment the loader ran. The runtime graph assertion is the rule that
     * refuses it, and this drives that assertion through `runTrustedGithubWriteCommand` with a
     * synthetic loader whose local import is undeclared — exempting the loader from the runtime
     * local-dependency rule would leave no case that reddens.
     */
    it('refuses a loader local import the declared snapshot cannot resolve', async () => {
        const loader = readFileSync(join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'utf8');
        const syntheticLoader = `${loader}\nimport './loaderOnlyLocal.ts';\n`;

        await expect(runTrustedDeliverWithLoader(syntheticLoader)).rejects.toThrow(
            /scripts\/trustedGithubWriteBootstrap\.ts imports unchecked local dependency scripts\/loaderOnlyLocal\.ts/
        );
    });

    /**
     * The snapshot is a temporary directory holding nothing but `scripts/`, so Node resolves a bare
     * specifier upward from there, finds no `node_modules`, and kills the command with
     * `ERR_MODULE_NOT_FOUND` partway through a delivery. Checking only local specifiers left that
     * failure mode invisible until it happened, which is why it is refused before anything executes.
     *
     * A bare package is named by three shapes, not one. A rule that read only a `from` clause let the
     * side-effect statement and the dynamic call straight through — and the dynamic call is the shape
     * the loader itself uses, so the rule passed on that file by never seeing its import at all.
     */
    it.each([
        {
            label: 'a bare package specifier no snapshot can resolve',
            poisoned: "import { parse } from 'yaml';",
        },
        {
            label: 'a re-exported bare package specifier',
            poisoned: "export { parse } from 'yaml';",
        },
        {
            label: 'a bare package imported for its side effects alone',
            poisoned: "import 'yaml';",
        },
        {
            label: 'a bare package reached through a dynamic import',
            poisoned: "const { parse } = await import('yaml');",
        },
    ])('refuses $label', async ({ poisoned }) => {
        expect(await snapshotRefusalFor(poisoned)).toMatch(
            /scripts\/deliverPullRequest\.ts imports yaml, which does not resolve in the trusted snapshot/
        );
    });

    it('refuses an import of the loader the snapshot never executes', async () => {
        expect(await snapshotRefusalFor("import { BOOTSTRAP_PATH } from './trustedGithubWriteBootstrap.ts';")).toMatch(
            /scripts\/deliverPullRequest\.ts imports scripts\/trustedGithubWriteBootstrap\.ts, which the trusted snapshot never executes/
        );
    });

    /**
     * A dynamic module load whose specifier is computed — `import(expr)`, `require(expr)`, or
     * `createRequire(...)(expr)` — is not a literal the graph can check, and the snapshot writes only
     * the declared sources, so it resolves nothing at delivery time. The graph assertion must refuse
     * it, naming the file and the shape, rather than silently skipping it while reporting coverage it
     * does not have.
     */
    it.each([
        {
            label: 'a computed dynamic import',
            poisoned: "const specifier = './unchecked.ts';\nawait import(specifier);",
            shape: 'import(...)',
        },
        {
            label: 'a computed require',
            poisoned: "const specifier = './unchecked.ts';\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a computed createRequire specifier',
            poisoned: "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)(someVariable);",
            shape: 'createRequire(...)(...)',
        },
        {
            label: 'a computed require.resolve',
            poisoned: "const specifier = './unchecked.ts';\nrequire.resolve(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a dynamic import template with a substitution',
            poisoned: "const name = 'unchecked';\nawait import(`./${name}.ts`);",
            shape: 'import(...)',
        },
        {
            label: 'a concatenated dynamic import specifier',
            poisoned: "const suffix = '.bak';\nawait import('./canonicalRecord.ts' + suffix);",
            shape: 'import(...)',
        },
        {
            label: 'a member-called dynamic import specifier',
            poisoned: "await import('./canonicalRecord.ts'.replace('.ts', '.bak'));",
            shape: 'import(...)',
        },
        {
            label: 'a parenthesised literal concatenated with a suffix',
            poisoned: "const suffix = '.bak';\nawait import(('./canonicalRecord.ts') + suffix);",
            shape: 'import(...)',
        },
        {
            label: 'a concatenated require specifier',
            poisoned: "const suffix = '.bak';\nrequire('./canonicalRecord.ts' + suffix);",
            shape: 'require(...)',
        },
        {
            label: 'a member-called require specifier',
            poisoned: "require('./canonicalRecord.ts'.replace('.ts', '.bak'));",
            shape: 'require(...)',
        },
        {
            label: 'a concatenated createRequire specifier',
            poisoned:
                "import { createRequire } from 'node:module';\nconst suffix = '.bak';\ncreateRequire(import.meta.url)('./canonicalRecord.ts' + suffix);",
            shape: 'createRequire(...)(...)',
        },
        {
            label: 'a member-called createRequire specifier',
            poisoned:
                "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)('./canonicalRecord.ts'.replace('.ts', '.bak'));",
            shape: 'createRequire(...)(...)',
        },
        {
            label: 'a require call whose argument is an object literal',
            poisoned: 'require({ specifier });',
            shape: 'require(...)',
        },
    ])('refuses $label in the graph assertion', async ({ poisoned, shape }) => {
        expect(await snapshotRefusalFor(poisoned)).toContain(
            `scripts/deliverPullRequest.ts loads a module through a computed ${shape} specifier, which the trusted snapshot cannot resolve`
        );
    });

    /**
     * The four shapes #4818 reproduces, refused through the same graph assertion every executed
     * source passes. Each one is decided by a separate rule, so each carries its own reproduction:
     * a statement-position regex after a control header's `)` or after `else` swallowed the rest of
     * the file behind the apostrophe it opened; `(0, require)` and `(require)` are the `require`
     * callee wrapped rather than spelled; a name bound to a created require or to an aliased
     * `createRequire` reaches the same loader; an operand-position object literal's `}` divides
     * rather than opening a regex that swallows the call; and a regex holding `}` or `]` sitting in a
     * binding pattern made the argument list look like a parameter list. Three boundary cases pin the
     * two rules narrowed afterwards: a `{` after an arrow's `=>` or after a generic list is a block
     * body, not an operand-position object literal, so its `}` keeps the statement-end reading, and
     * `else` is the keyword only when no `.`, `#`, or identifier character precedes it.
     */
    it.each([
        {
            label: 'a statement-position regex after a control header',
            poisoned: "if (ok) /don't/.test(line);\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a statement-position regex after an else',
            poisoned: "if (x) run(); else /don't/.test(line);\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a statement-position regex after an arrow body',
            poisoned: "const f = () => {}\n/don't/.test(line);\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a statement-position regex after a generic class body',
            poisoned: "class Registry<T> { value!: T }\n/don't/.test(line);\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a division after a private else member',
            poisoned:
                'class Gauge {\n    #else = 2;\n    ratio() {\n        return this.#else / require(specifier) / 2;\n    }\n}',
            shape: 'require(...)',
        },
        {
            label: 'a statement-position regex before a dynamic import',
            poisoned: "if (ok) /don't/.test(line);\nawait import(specifier);",
            shape: 'import(...)',
        },
        {
            label: 'a comma-sequence require callee',
            poisoned: '(0, require)(specifier);',
            shape: 'require(...)',
        },
        {
            label: 'a parenthesised require callee',
            poisoned: '(require)(specifier);',
            shape: 'require(...)',
        },
        {
            label: 'a name bound to a created require',
            poisoned: 'const load = createRequire(import.meta.url);\nload(specifier);',
            shape: 'require(...)',
        },
        {
            label: 'a name bound to an aliased createRequire import',
            poisoned:
                "import { createRequire as makeRequire } from 'node:module';\nmakeRequire(import.meta.url)(specifier);",
            shape: 'createRequire(...)(...)',
        },
        {
            label: 'a load after an operand-position object literal divided by it',
            poisoned: 'const r = {} / import(specifier) / 2;',
            shape: 'import(...)',
        },
        {
            label: 'a load after a declaration object literal divided by it',
            poisoned: 'const r = {} / require(specifier) / 2;',
            shape: 'require(...)',
        },
        {
            label: 'a load after a type alias type literal at statement position',
            poisoned: "type T = { a: number }\n/don't/.test(line);\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a load after an intersection type literal at statement position',
            poisoned: "type T = A & { b: number }\n/don't/.test(line);\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a division through a private member named after a control keyword',
            poisoned:
                'class Gauge {\n    #while(n) { return n; }\n    ratio() {\n        return this.#while(1) / require(specifier) / 2;\n    }\n}',
            shape: 'require(...)',
        },
        {
            label: 'a load reached through a bound name beside a nested declaration of it',
            poisoned: 'const load = require;\nfunction outer(s) { return s; }\nload(specifier);',
            shape: 'require(...)',
        },
        {
            label: 'a load after an object literal divided in a return',
            poisoned: 'function f() { return {} / require(specifier) / 2; }',
            shape: 'require(...)',
        },
        {
            label: 'a regex brace in the argument list',
            poisoned: "const specifier = 'yaml';\nrequire({ a: /}:/, b: specifier }['b']);",
            shape: 'require(...)',
        },
        {
            label: 'a regex bracket in an array binding pattern',
            poisoned: "const specifier = 'yaml';\nrequire([/]:/, specifier]['1']);",
            shape: 'require(...)',
        },
    ])('refuses $label as a computed load', async ({ poisoned, shape }) => {
        expect(await snapshotRefusalFor(poisoned)).toContain(
            `scripts/deliverPullRequest.ts loads a module through a computed ${shape} specifier, which the trusted snapshot cannot resolve`
        );
    });

    /**
     * The computed-load refusal must never fire when the first argument is a literal the snapshot can
     * resolve, whatever follows it: a second options argument, an options object on `require.resolve`,
     * an `as` cast, or a trailing comma all leave the specifier static, and `snapshotImportSpecifiers`
     * already collects that literal. Refusing here would split one specifier across the two scanners —
     * the graph check would reject a source the import scan declares resolved.
     */
    it.each([
        {
            label: 'a static dynamic import with a second argument',
            source: "await import('./checked.ts', { with: { type: 'json' } });",
            specifier: './checked.ts',
        },
        {
            label: 'a static require.resolve with an options object',
            source: "require.resolve('./checked.ts', { paths: ['/tmp'] });",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with an as-expression',
            source: "await import('./checked.ts' as string);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with as-const',
            source: "await import('./checked.ts' as const);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a satisfies-expression',
            source: "await import('./checked.ts' satisfies string);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a chained as-cast',
            source: "await import('./checked.ts' as unknown as string);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a generic cast type',
            source: "await import('./checked.ts' as Record<string, unknown>);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with as-const then satisfies a generic',
            source: "await import('./checked.ts' as const satisfies Record<string, unknown>);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with an array cast type',
            source: "await import('./checked.ts' as string[]);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a generic named cast type',
            source: "await import('./checked.ts' as Foo<Bar>);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a function cast type',
            source: "await import('./checked.ts' as (a: string) => void);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a tuple cast type',
            source: "await import('./checked.ts' as [string]);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a union cast type',
            source: "await import('./checked.ts' as A | B);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with an object cast type',
            source: "await import('./checked.ts' as { x: number });",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import narrowed with a typeof cast type',
            source: "await import('./checked.ts' as typeof Foo);",
            specifier: './checked.ts',
        },
        {
            label: 'a parenthesised literal dynamic import',
            source: "await import(('./checked.ts'));",
            specifier: './checked.ts',
        },
        {
            label: 'a parenthesised literal require',
            source: "require(('./checked.ts'));",
            specifier: './checked.ts',
        },
        {
            label: 'a parenthesised literal createRequire specifier',
            source: "import { createRequire } from 'node:module';\ncreateRequire(import.meta.url)(('./checked.ts'));",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import with a trailing comma',
            source: "await import('./checked.ts',);",
            specifier: './checked.ts',
        },
        {
            label: 'a require specifier narrowed with a leading angle-bracket assertion',
            source: "require(<string>'./checked.ts');",
            specifier: './checked.ts',
        },
        {
            label: 'a dynamic import specifier narrowed with a leading angle-bracket assertion',
            source: "await import(<string>'./checked.ts');",
            specifier: './checked.ts',
        },
        {
            label: 'a createRequire specifier narrowed with a leading angle-bracket assertion',
            source: "createRequire(import.meta.url)(<string>'./checked.ts');",
            specifier: './checked.ts',
        },
        {
            label: 'a parenthesised literal require with a non-null assertion',
            source: "require(('./checked.ts')!);",
            specifier: './checked.ts',
        },
        {
            label: 'a literal require with a non-null assertion',
            source: "require('./checked.ts'!);",
            specifier: './checked.ts',
        },
        {
            label: 'a parenthesised literal require narrowed and non-null asserted',
            source: "require(<string>('./checked.ts')!);",
            specifier: './checked.ts',
        },
    ])('admits $label as a static specifier, never a computed load', ({ source, specifier }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([]);
        expect(snapshotImportSpecifiers(source)).toContain(specifier);
    });

    /**
     * The erased wrappers above are admitted only around a literal specifier. The same wrappers on a
     * computed operand — an angle-bracket assertion or non-null assertion applied to a variable — must
     * stay refused, because the value is still computed.
     */
    it('keeps angle-bracket and non-null assertions on a computed operand refused', () => {
        expect(snapshotComputedDynamicSpecifiers('require(<string>specifier)')).toEqual(['require(...)']);
        expect(snapshotComputedDynamicSpecifiers('require(specifier!)')).toEqual(['require(...)']);
        expect(snapshotComputedDynamicSpecifiers('await import(<string>specifier)')).toEqual(['import(...)']);
        expect(snapshotComputedDynamicSpecifiers('createRequire(import.meta.url)(<string>specifier)')).toEqual([
            'createRequire(...)(...)',
        ]);
    });

    /**
     * A comparison inside a cast type — `'./checked.ts' as string < 'y' ? … : …` — is a value
     * comparison whose result selects the specifier, not a generic argument list. Read as a type, the
     * `<` opens a generic level that never closes, swallowing the whole ternary and missing the
     * computed load. The `<` is a type-argument opener only when its level closes before the cast
     * ends; otherwise the cast ends at the `<` and the remainder is expression syntax again.
     */
    it.each([
        {
            label: 'a comparison inside a cast type selecting the import specifier',
            source: "await import('./checked.ts' as string < 'y' ? './other.ts' : './checked.ts');",
            shape: 'import(...)',
        },
        {
            label: 'a comparison inside a cast type selecting the require specifier',
            source: "require('./checked.ts' as string < 'y' ? './other.ts' : './checked.ts');",
            shape: 'require(...)',
        },
        {
            label: 'a comparison inside a cast type selecting the createRequire specifier',
            source: "createRequire(import.meta.url)('./checked.ts' as string < 'y' ? './other.ts' : './checked.ts');",
            shape: 'createRequire(...)(...)',
        },
    ])('refuses $label as a computed load', ({ source, shape }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([shape]);
    });

    /**
     * A value operator after a completed cast type is value syntax, not part of the erased type, so a
     * specifier built from it is computed. Word operators (`&&`, `||`, `instanceof`, `in`) and a
     * `+`/`-` directly before a digit all follow the type and must end the cast; otherwise the
     * scanner swallows the operator and its right operand as type syntax and reports a static load
     * the source never performs. The comparison case above ends the cast at the `<`; these end it at
     * the operator itself.
     */
    it.each([
        {
            label: 'a word-and operator after a cast type building the require specifier',
            source: "const loaded = require('./checked.ts' as string && './other.ts');",
            shape: 'require(...)',
        },
        {
            label: 'a binary plus after a cast type building the require specifier',
            source: "const loaded = require('./checked.ts' as string +2);",
            shape: 'require(...)',
        },
        {
            label: 'a word-or operator after a conditional cast type building the require specifier',
            source: "const loaded = require('./checked.ts' as A extends string ? R : never || './other.ts');",
            shape: 'require(...)',
        },
    ])('refuses $label as a computed load', ({ source, shape }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([shape]);
    });

    /**
     * A cast type may carry type-only syntax that a value operator would mimic: a conditional type
     * (`A extends B ? C : D`, including nested conditional types and a function type's return type)
     * whose `?` and `:` are type syntax once an `extends` precedes them at the same level, and a
     * numeric literal type (`-1`) with a leading sign. These are erased at run time, so the specifier
     * stays the literal and the cast is admitted rather than reported as a computed load. The
     * value-ternary guard is the comparison case above: without `extends`, a `?` still ends the cast.
     * Each case asserts both halves of admission — no computed shape and the literal still collected —
     * so a scanner that stopped refusing the computed load without collecting the literal would fail.
     */
    it.each([
        {
            label: 'a static dynamic import cast to a conditional type',
            source: "await import('./checked.ts' as A extends B ? C : D);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import cast to a function type returning a conditional type',
            source: "await import('./checked.ts' as () => A extends B ? C : D);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import cast to a negative literal type',
            source: "await import('./checked.ts' as -1);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import cast to a conditional type with a function-returning-conditional extends type',
            source: "await import('./checked.ts' as A extends () => B extends C ? D : E ? F : G);",
            specifier: './checked.ts',
        },
        {
            label: 'a static dynamic import cast to a function type returning a conditional with a function-returning-conditional extends type',
            source: "await import('./checked.ts' as () => A extends () => B extends C ? D : E ? F : G);",
            specifier: './checked.ts',
        },
    ])('admits $label as a static specifier, never a computed load', ({ source, specifier }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([]);
        expect(snapshotImportSpecifiers(source)).toContain(specifier);
    });

    // Pins the unarmed `?` arm of `skipTypeExpression`: a top-level `?` with no armed `extends` is a
    // value ternary, so the cast ends before it and the specifier is computed.
    it('refuses a plain value ternary after a cast type as a computed load', () => {
        expect(snapshotComputedDynamicSpecifiers("require('./checked.ts' as string ? './a.ts' : './b.ts')")).toEqual([
            'require(...)',
        ]);
    });

    // Pins the word-operator arm of `skipTypeExpression`: `instanceof` and `in` are never type
    // syntax, so the cast ends before them and the specifier is computed.
    it('refuses instanceof and in after a cast type as a computed load', () => {
        expect(snapshotComputedDynamicSpecifiers("await import('./checked.ts' as string instanceof Foo)")).toEqual([
            'import(...)',
        ]);
        expect(snapshotComputedDynamicSpecifiers("await import('./checked.ts' as string in obj)")).toEqual([
            'import(...)',
        ]);
    });

    // Pins the leading-sign arm of `skipTypeExpression`: a `-` before a digit is the sign of a
    // numeric literal type only where a type atom begins; after a completed type it is a value
    // operator, so the cast ends before it and the specifier is computed.
    it('refuses a minus before a digit after a cast type as a computed load', () => {
        expect(snapshotComputedDynamicSpecifiers("require('./checked.ts' as string -2)")).toEqual(['require(...)']);
    });

    // Pins the union/intersection and arrow resets of `skipTypeExpression`: `|`, `&`, and `=>` clear
    // the type-atom marker, so the `-1` after either is the sign of a new numeric literal type and
    // the cast stays a type, admitting the literal with its specifier still collected.
    it('admits a cast whose union or arrow reset reopens a literal type, with the literal collected', () => {
        expect(snapshotComputedDynamicSpecifiers("await import('./checked.ts' as A | -1)")).toEqual([]);
        expect(snapshotImportSpecifiers("await import('./checked.ts' as A | -1)")).toContain('./checked.ts');
        expect(snapshotComputedDynamicSpecifiers("await import('./checked.ts' as () => -1)")).toEqual([]);
        expect(snapshotImportSpecifiers("await import('./checked.ts' as () => -1)")).toContain('./checked.ts');
    });

    /**
     * A real call is admitted as a declaration when the rule reads the single token after the closing
     * parenthesis instead of the enclosing construct. `flag ? require(spec) : undefined`,
     * `case require(spec):`, `class X extends require(spec) {}`, and a statement-start call before an
     * ASI block all close the parenthesis with `{` or `:` and are calls. The declaration-context rule
     * reads the name's position — `function`, a method position, or a parameter position — and refuses
     * them. The block case pins the statement-start form; a call inside a brace a statement block
     * provably opens (`function load() { require(spec)\n{ run(); } }`) is refused by the same rule
     * since #4835, while a brace after a `:` or an `=>` stays undecided there: a labeled block, an
     * arrow body, and a type literal at an annotation or an arrow's return type all put a member
     * behind it.
     */
    it.each([
        {
            label: 'a require call in a ternary consequent',
            source: "const spec = './unchecked.ts';\nconst loaded = flag ? require(spec) : undefined;",
        },
        {
            label: 'a require call in a switch case',
            source: 'switch (mode) {\n  case require(spec):\n    break;\n}',
        },
        {
            label: 'a require call in a class heritage clause',
            source: 'class Loaded extends require(spec) {}',
        },
        {
            label: 'a statement-start require call before an asi block',
            source: 'require(spec)\n{ run(); }',
        },
        {
            label: 'a require call after a line comment ending in a brace',
            source: "const spec = './unchecked.ts';\nconst loaded = flag ? // {\nrequire(spec) : undefined;",
        },
        {
            label: 'a require call after a line comment ending in a parenthesis',
            source: "const spec = './unchecked.ts';\nconst loaded = flag ? // (\nrequire(spec) : undefined;",
        },
        {
            label: 'a require call after a line comment ending in a comma',
            source: "const spec = './unchecked.ts';\nconst loaded = flag ? // ,\nrequire(spec) : undefined;",
        },
    ])('refuses $label as a computed load', ({ source }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual(['require(...)']);
    });

    /**
     * A dot-ending line comment and a spread's three dots are not member access, so a load behind
     * either is still refused as computed: `isPrecededByDotAccess` walks back over whitespace and
     * comments to decide whether `import`, `require`, or `createRequire` is a member call, and a `.`
     * that ends a line comment or belongs to a `...` spread must not hide the load from the scan.
     * Without the line-comment walk the comment's final `.` is read as the member-access dot; without
     * the spread rule the third dot of `...` is.
     */
    it.each([
        {
            label: 'a require load after a dot-ending line comment',
            source: "const specifier = './unchecked.ts';\n// Fall back to the plugin entry.\nrequire(specifier);",
            shape: 'require(...)',
        },
        {
            label: 'a dynamic import after a dot-ending line comment',
            source: "const specifier = './unchecked.ts';\n// Fall back to the plugin entry.\nimport(specifier);",
            shape: 'import(...)',
        },
        {
            label: 'a createRequire load after a dot-ending line comment',
            source: "import { createRequire } from 'node:module';\n// Fall back to the plugin entry.\ncreateRequire(import.meta.url)(specifier);",
            shape: 'createRequire(...)(...)',
        },
        {
            label: 'a require load spread into an array',
            source: "const specifier = './unchecked.ts';\n[...require(specifier)];",
            shape: 'require(...)',
        },
        {
            label: 'a dynamic import spread into an array',
            source: "const specifier = './unchecked.ts';\n[...import(specifier)];",
            shape: 'import(...)',
        },
        {
            label: 'a createRequire load spread into an array',
            source: "import { createRequire } from 'node:module';\n[...createRequire(import.meta.url)(specifier)];",
            shape: 'createRequire(...)(...)',
        },
    ])('refuses $label as a computed load', ({ source, shape }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([shape]);
    });

    /**
     * A `//` inside a regex literal is a character class, not a comment opener, so the line-comment
     * walk must not read it as one. `const re = /[.//]/;` ends with a `;` whose preceding `.` belongs
     * to the regex body; without skipping the regex the back-walk jumps over the `;` to that `.` and
     * reads the following `require`, `import`, or `createRequire` as a member call, hiding the
     * computed load.
     */
    it.each([
        {
            label: 'a require load after a regex literal whose body holds a dot and slashes',
            source: 'const re = /[.//]/;\nrequire(specifier);',
            shape: 'require(...)',
        },
        {
            label: 'a dynamic import after a regex literal whose body holds a dot and slashes',
            source: 'const re = /[.//]/;\nimport(specifier);',
            shape: 'import(...)',
        },
        {
            label: 'a createRequire load after a regex literal whose body holds a dot and slashes',
            source: "import { createRequire } from 'node:module';\nconst re = /[.//]/;\ncreateRequire(import.meta.url)(specifier);",
            shape: 'createRequire(...)(...)',
        },
    ])('refuses $label as a computed load', ({ source, shape }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([shape]);
    });

    /**
     * A parenthesized list whose first argument is a parameter list — `name: type`, `name?: type`,
     * `...args: type`, or a destructuring pattern followed by a type — is a TypeScript declaration,
     * never a call: no module specifier can take that shape, so it must not be read as a computed
     * load. An object-literal argument (`require({ specifier })`) has no type annotation and stays a
     * computed load. The scan decides by shape, not by one `identifier :` spelling, so optional,
     * empty, rest, destructured, and comment-or-whitespace-separated parameter lists all pass.
     */
    it.each([
        {
            label: 'a require-typed object member',
            source: 'type Sandbox = { require(specifier: string): unknown };',
        },
        {
            label: 'a require-named call-signature parameter',
            source: 'declare function load(require(specifier): unknown): void;',
        },
        {
            label: 'a require-named ambient function declaration',
            source: 'declare function require(moduleName: string): unknown;',
        },
        {
            label: 'a require-named ambient declaration with an optional parameter',
            source: 'declare function require(moduleName?: string): unknown;',
        },
        {
            label: 'a require-named ambient declaration with no parameters',
            source: 'declare function require(): unknown;',
        },
        {
            label: 'a require-named ambient declaration with a rest parameter',
            source: 'declare function require(...args: unknown[]): unknown;',
        },
        {
            label: 'a require-named ambient declaration with a destructured parameter',
            source: 'declare function require({ resolve }: { resolve: unknown }): unknown;',
        },
        {
            label: 'a require-named parameter list with a comment before the type annotation',
            source: 'declare function require(moduleName /* optional */ : string): unknown;',
        },
        {
            label: 'a require-named function declaration with an untyped parameter',
            source: 'function require(name) {}',
        },
        {
            label: 'a require-named object method with a default-valued parameter',
            source: "const o = { require(name = 'x') { return name; } }",
        },
        {
            label: 'a require-named class method with an untyped parameter',
            source: 'class C { require(name) {} }',
        },
        {
            label: 'a require-named function declaration with a destructured parameter',
            source: 'function require({ specifier }) { return specifier; }',
        },
        {
            label: 'a require-named ambient overload with a typed parameter',
            source: 'declare function require(name: string);',
        },
        {
            label: 'a require-named ambient overload with an optional parameter',
            source: 'declare function require(name?: string);',
        },
        {
            label: 'a require-named static class method',
            source: 'class ModuleLoader { static require(specifier: string) { return specifier; } }',
        },
        {
            label: 'a require-named async class method',
            source: 'class ModuleLoader { async require(specifier: string) { return specifier; } }',
        },
        {
            label: 'a require-named public class method',
            source: 'class ModuleLoader { public require(specifier: string) { return specifier; } }',
        },
        {
            label: 'a require-named protected class method',
            source: 'class ModuleLoader { protected require(specifier: string) { return specifier; } }',
        },
        {
            label: 'a require-named class getter',
            source: 'class ModuleLoader { get require() { return undefined; } }',
        },
        {
            label: 'a require-named class setter',
            source: 'class ModuleLoader { set require(value: string) {} }',
        },
        {
            label: 'a require-named abstract class method',
            source: 'abstract class ModuleLoader { abstract require(specifier: string): unknown; }',
        },
        {
            label: 'a require-named generator class method',
            source: 'class ModuleLoader { *require() { yield 1; } }',
        },
        {
            label: 'a require-named async generator class method',
            source: 'class ModuleLoader { async *require() { yield 1; } }',
        },
        {
            label: 'a require-named generator function declaration',
            source: 'function* require() { yield 1; }',
        },
        {
            label: 'a require-named class method after a preceding class method',
            source: 'class ModuleLoader { load() {} require(specifier: string) { return specifier; } }',
        },
        {
            label: 'a require-named class method after a preceding class method with an untyped parameter',
            source: 'class ModuleLoader { load() {} require(name) {} }',
        },
        {
            label: 'a require-named interface member after a preceding property',
            source: 'interface Loader { version: string; require(specifier: string): unknown }',
        },
        {
            label: 'a require-named type-literal member after a preceding property',
            source: 'type Loader = { version: string; require(specifier: string): unknown }',
        },
    ])('admits $label that names require without loading anything', ({ source }) => {
        expect(snapshotComputedDynamicSpecifiers(source)).toEqual([]);
    });

    /**
     * The loader's exemption is one package in one file, and it is sound only because that import
     * never resolves from a snapshot: the launcher runs the loader from the protected primary
     * checkout, where the repository's packages do resolve, and the snapshot writes the loader
     * without ever importing it. The real loader is fed through the rule here rather than a fixture,
     * so widening the exemption — or letting the loader take a second package — fails.
     */
    it('exempts the loader own yaml dependency and no other bare package in it', async () => {
        const loader = readFileSync(join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'utf8');

        await expect(runTrustedDeliverWithLoader(loader)).resolves.toBe(0);
        await expect(runTrustedDeliverWithLoader(`${loader}\nawait import('chalk');\n`)).rejects.toThrow(
            /scripts\/trustedGithubWriteBootstrap\.ts imports chalk, which does not resolve in the trusted snapshot/
        );
    });

    /**
     * The exemption above is only sound while the loader itself needs it, and it does: `deliver`
     * parses the gating workflow with the repository's YAML package, which no snapshot can reach.
     * Behind a dynamic call, because no non-delivery command reads a workflow or may fail to start
     * over a package it never uses.
     */
    it('imports the yaml parser only from the loader, and never statically', () => {
        const loader = readFileSync(join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'utf8');

        expect(loader).not.toMatch(/^import .*from ['"]yaml['"]/m);
        expect(loader).toMatch(/await import\('yaml'\)/);
    });

    it('runs the package route only from the protected primary root and snapshots modified helpers', () => {
        expect(trustedDependencyPaths('lane:publish')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/publishLane.ts',
            'scripts/pullRequestReadiness.ts',
            'scripts/sharedGitConfig.ts',
            'scripts/customLanePath.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/isolatedGitTransport.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
            'scripts/testInstructions.ts',
            'scripts/testInstructionVocabulary.ts',
            ...stackSummarySources,
        ]);
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-package-'));
        const checkout = join(fixtureRoot, 'checkout');
        const lane = join(fixtureRoot, 'lane');
        const policyLog = join(fixtureRoot, 'policy.log');
        mkdirSync(checkout);
        try {
            trustedPublishFixture(checkout, 'checkout');
            writeFileSync(
                join(checkout, 'scripts/githubAppIdentity.ts'),
                'export const publishingPermission = "workflow-write";\n'
            );

            runPackageRoute(checkout, ['lane:publish', policyLog]);

            expect(readFileSync(policyLog, 'utf8')).toBe('checkout:ordinary\n');

            writeFileSync(
                join(checkout, 'scripts/trustedGithubWriteBootstrap.ts'),
                `${readFileSync(join(checkout, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8')}\n// lane-local drift\n`
            );
            expect(() => runPackageRoute(checkout, ['lane:publish', policyLog])).toThrow(
                /protected primary launcher does not match/
            );

            runGit(checkout, ['restore', 'scripts/trustedGithubWriteBootstrap.ts']);
            runGit(checkout, ['worktree', 'add', '-b', 'agent/test-current-route', lane]);
            expect(() => runPackageRoute(lane, ['lane:publish', policyLog])).toThrow(/protected primary checkout/);
        } finally {
            removeTemporaryDirectory(fixtureRoot);
        }
    }, 30_000);

    it('publishes a pre-migration lane through the primary package without executing its package route', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-primary-lane-route-'));
        const primary = join(fixtureRoot, 'primary');
        const lane = join(fixtureRoot, 'old-lane');
        const policyLog = join(fixtureRoot, 'policy.log');
        const poisonLog = join(fixtureRoot, 'poison.log');
        try {
            trustedPublishFixture(primary, 'primary');
            runGit(primary, ['worktree', 'add', '-b', 'agent/old-lane', lane]);
            writeFileSync(join(primary, 'main-advanced.txt'), 'new launcher-era main\n');
            runGit(primary, ['add', 'main-advanced.txt']);
            runGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: advance main past old lane']);
            runGit(primary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
            publishLauncherOrigin((args) => runGit(primary, args), launcherFixtureOrigin(primary));
            writeFileSync(
                join(lane, 'package.json'),
                JSON.stringify({
                    type: 'module',
                    private: true,
                    scripts: { 'lane:publish': 'node poison.mjs' },
                })
            );
            writeFileSync(
                join(lane, 'poison.mjs'),
                `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(poisonLog)}, 'entered');\n`
            );

            runPackageRoute(primary, ['lane:publish', '--lane', lane, policyLog]);

            expect(readFileSync(policyLog, 'utf8')).toBe('primary:ordinary\n');
            expect(existsSync(poisonLog)).toBe(false);
        } finally {
            removeTemporaryDirectory(fixtureRoot);
        }
    }, 30_000);

    it('resolves the trusted snapshot with no inherited Git or GitHub routing', () => {
        const env = trustedGitReadEnv({
            PATH: '/usr/bin',
            Git_Dir: '/hostile/.git',
            gIt_Work_Tree: '/hostile',
            Gh_Token: 'personal',
            Github_Token: 'actions',
            Sourdaw_Github_App_Private_Key: 'secret',
            Sourdaw_Trusted_Repository_Root: '/repo',
            Sourdaw_Trusted_Primary_Root: '/hostile/primary',
            Sourdaw_Trusted_Common_Dir: '/hostile/common',
            Sourdaw_Trusted_Git_Path: '/hostile/git',
            Sourdaw_Trusted_Gh_Path: '/hostile/gh',
            Sourdaw_Trusted_Ps_Path: '/hostile/ps',
            Sourdaw_Trusted_Powershell_Path: '/hostile/powershell.exe',
            Sourdaw_Trusted_Origin_Commit: 'b'.repeat(40),
            Sourdaw_Trusted_Gate_Workflow: '{"jobs":{}}',
            Node_Options: '--import=/hostile/preload.mjs',
            nOdE_Path: '/hostile/modules',
            Ssh_Auth_Sock: '/hostile/agent.sock',
            SOURDAW_RENDER_PROFILE: 'focused',
        });

        expect(env.Git_Dir).toBeUndefined();
        expect(env.gIt_Work_Tree).toBeUndefined();
        expect(env.Gh_Token).toBeUndefined();
        expect(env.Github_Token).toBeUndefined();
        expect(env.Sourdaw_Github_App_Private_Key).toBeUndefined();
        expect(env.Sourdaw_Trusted_Repository_Root).toBeUndefined();
        expect(env.Sourdaw_Trusted_Primary_Root).toBeUndefined();
        expect(env.Sourdaw_Trusted_Common_Dir).toBeUndefined();
        expect(env.Sourdaw_Trusted_Git_Path).toBeUndefined();
        expect(env.Sourdaw_Trusted_Gh_Path).toBeUndefined();
        expect(env.Sourdaw_Trusted_Ps_Path).toBeUndefined();
        expect(env.Sourdaw_Trusted_Powershell_Path).toBeUndefined();
        expect(env.Sourdaw_Trusted_Origin_Commit).toBeUndefined();
        expect(env.Sourdaw_Trusted_Gate_Workflow).toBeUndefined();
        expect(env.Node_Options).toBeUndefined();
        expect(env.nOdE_Path).toBeUndefined();
        expect(env.Ssh_Auth_Sock).toBeUndefined();
        expect(env.SOURDAW_RENDER_PROFILE).toBe('focused');
        expect(env.PATH).toBe('/usr/bin');
        expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null');
        expect(env.GIT_CONFIG_SYSTEM).toBe('/dev/null');
        expect(env.GIT_NO_REPLACE_OBJECTS).toBe('1');
    });

    it('does not enter inherited Node preloads or child PATH shims', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-child-env-'));
        const preloadMarker = join(root, 'preload-entered');
        const pathMarker = join(root, 'path-entered');
        const preload = join(root, 'preload.mjs');
        const hostileBin = join(root, 'hostile-bin');
        const hostileGit = join(hostileBin, 'git');
        const previousNodeOptions = process.env.NODE_OPTIONS;
        const previousPath = process.env.PATH;
        try {
            mkdirSync(hostileBin);
            writeFileSync(
                preload,
                `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(preloadMarker)}, 'entered');\n`
            );
            writeFileSync(hostileGit, `#!/bin/sh\nprintf entered > ${JSON.stringify(pathMarker)}\nexit 91\n`);
            chmodSync(hostileGit, 0o700);
            process.env.NODE_OPTIONS = `--import=${preload}`;
            process.env.PATH = `${hostileBin}:${previousPath ?? ''}`;
            const gitPath = execFileSync('/usr/bin/which', ['git'], {
                encoding: 'utf8',
                env: { ...process.env, PATH: previousPath },
            }).trim();
            const ghPath = execFileSync('/usr/bin/which', ['gh'], {
                encoding: 'utf8',
                env: { ...process.env, PATH: previousPath },
            }).trim();
            const snapshot = {
                commit: 'a'.repeat(40),
                sources: new Map([
                    [
                        'scripts/deliverPullRequest.ts',
                        "import { spawnSync } from 'node:child_process'; export async function runDeliverCli() { const result = spawnSync('git', ['--version']); return result.status ?? 1; }",
                    ],
                ]),
                launcher: { primaryRoot: '/repo', commonDir: '/repo/.git', gitPath, ghPath },
            };

            expect(trustedSnapshotEnv(snapshot).NODE_OPTIONS).toBeUndefined();
            await expect(executeTrustedSnapshot('deliver', [], snapshot)).resolves.toBe(0);
            expect(existsSync(preloadMarker)).toBe(false);
            expect(existsSync(pathMarker)).toBe(false);
        } finally {
            if (previousNodeOptions === undefined) {
                delete process.env.NODE_OPTIONS;
            } else {
                process.env.NODE_OPTIONS = previousNodeOptions;
            }
            process.env.PATH = previousPath;
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('rejects Windows command scripts as trusted executable bindings', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-win32-command-scripts-'));
        const commandBin = join(fixtureRoot, 'bin');
        const commandScript = join(commandBin, 'gh.cmd');
        const batchScript = join(commandBin, 'git.bat');
        try {
            mkdirSync(commandBin);
            writeFileSync(commandScript, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
            writeFileSync(batchScript, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
            chmodSync(commandScript, 0o700);
            chmodSync(batchScript, 0o700);
            expect(() =>
                resolveTrustedExecutable('gh', { PATH: commandBin, PATHEXT: '.EXE;.CMD;.BAT' }, 'win32')
            ).toThrow(/cannot resolve trusted gh executable/i);
            expect(() =>
                resolveTrustedExecutable('git', { PATH: commandBin, PATHEXT: '.EXE;.CMD;.BAT' }, 'win32')
            ).toThrow(/cannot resolve trusted git executable/i);
        } finally {
            removeTemporaryDirectory(fixtureRoot);
        }
    }, 30_000);

    // Every case clones the git-backed primary fixture, which the hooks build and remove (#5229).
    describe('trusted launcher bindings with shared primary fixture', { timeout: 30_000 }, () => {
        beforeAll(() => {
            ensureTrustedPublishPrimaryTemplate();
        }, 30_000);

        afterAll(() => {
            if (trustedPublishPrimaryTemplateRoot !== undefined) {
                removeTemporaryDirectory(trustedPublishPrimaryTemplateRoot);
                trustedPublishPrimaryTemplateRoot = undefined;
            }
        }, 30_000);

        it('binds split trusted git, gh, and ps paths and carries them into the snapshot env', () => {
            const { fixtureRoot, primary } = cloneTrustedPublishPrimaryFixture('sourdaw-split-trusted-tools-');
            const gitBin = join(fixtureRoot, 'git-bin');
            const ghBin = join(fixtureRoot, 'gh-bin');
            const psBin = join(fixtureRoot, 'ps-bin');
            const gitWrapper = join(gitBin, 'git');
            const ghWrapper = join(ghBin, 'gh');
            const psWrapper = join(psBin, 'ps');
            const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
            const realGh = execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim();
            const realPs = execFileSync('/usr/bin/which', ['ps'], { encoding: 'utf8' }).trim();
            try {
                mkdirSync(gitBin);
                mkdirSync(ghBin);
                mkdirSync(psBin);
                writeFileSync(gitWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`);
                writeFileSync(ghWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGh)} "$@"\n`);
                writeFileSync(psWrapper, `#!/bin/sh\nexec ${JSON.stringify(realPs)} "$@"\n`);
                chmodSync(gitWrapper, 0o700);
                chmodSync(ghWrapper, 0o700);
                chmodSync(psWrapper, 0o700);

                const binding = resolveTrustedLauncherBinding(
                    primary,
                    { PATH: [gitBin, ghBin, psBin].join(delimiter) },
                    'review:publish'
                );

                expect(binding.primaryRoot).toBe(realpathSync(primary));
                expect(binding.gitPath).toBe(realpathSync(gitWrapper));
                expect(binding.ghPath).toBe(realpathSync(ghWrapper));
                expect(binding.psPath).toBe(realpathSync(psWrapper));

                const env = trustedSnapshotEnv({
                    commit: 'a'.repeat(40),
                    sources: new Map(),
                    launcher: binding,
                });

                expect(env.SOURDAW_TRUSTED_GIT_PATH).toBe(binding.gitPath);
                expect(env.SOURDAW_TRUSTED_GH_PATH).toBe(binding.ghPath);
                expect(env.SOURDAW_TRUSTED_PS_PATH).toBe(binding.psPath);
                expect(env.PATH).toBe(
                    [
                        ...new Set([
                            realpathSync(gitBin),
                            realpathSync(ghBin),
                            realpathSync(psBin),
                            dirname(process.execPath),
                        ]),
                    ].join(delimiter)
                );
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        });

        it('does not discover or carry GitAI into the trusted snapshot environment', () => {
            const { fixtureRoot, primary } = cloneTrustedPublishPrimaryFixture('sourdaw-trusted-git-ai-');
            const gitBin = join(fixtureRoot, 'git-bin');
            const ghBin = join(fixtureRoot, 'gh-bin');
            const gitAiBin = join(fixtureRoot, 'git-ai-bin');
            const psBin = join(fixtureRoot, 'ps-bin');
            const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
            const realGh = execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim();
            try {
                for (const directory of [gitBin, ghBin, gitAiBin, psBin]) {
                    mkdirSync(directory);
                }
                writeFileSync(join(gitBin, 'git'), `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`);
                writeFileSync(join(ghBin, 'gh'), `#!/bin/sh\nexec ${JSON.stringify(realGh)} "$@"\n`);
                writeFileSync(join(gitAiBin, 'git-ai'), '#!/bin/sh\nexit 0\n');
                writeFileSync(join(psBin, 'ps'), '#!/bin/sh\nexit 0\n');
                for (const wrapper of [
                    join(gitBin, 'git'),
                    join(ghBin, 'gh'),
                    join(gitAiBin, 'git-ai'),
                    join(psBin, 'ps'),
                ]) {
                    chmodSync(wrapper, 0o700);
                }
                const pathValue = [gitBin, ghBin, gitAiBin, psBin].join(delimiter);

                const deliver = resolveTrustedLauncherBinding(primary, { PATH: pathValue }, 'deliver');
                expect(Reflect.has(deliver, 'gitAiPath')).toBe(false);
                const env = trustedSnapshotEnv(
                    {
                        commit: 'a'.repeat(40),
                        sources: new Map(),
                        launcher: deliver,
                    },
                    { SOURDAW_TRUSTED_GIT_AI_PATH: '/untrusted/git-ai' }
                );
                expect(env.SOURDAW_TRUSTED_GIT_AI_PATH).toBeUndefined();
                expect(env.PATH?.split(delimiter)).not.toContain(realpathSync(gitAiBin));

                const review = resolveTrustedLauncherBinding(primary, { PATH: pathValue }, 'review:publish');
                expect(Reflect.has(review, 'gitAiPath')).toBe(false);
                const bare = resolveTrustedLauncherBinding(
                    primary,
                    { PATH: [gitBin, ghBin, psBin].join(delimiter) },
                    'deliver'
                );
                expect(Reflect.has(bare, 'gitAiPath')).toBe(false);
                const bareEnv = trustedSnapshotEnv({
                    commit: 'a'.repeat(40),
                    sources: new Map(),
                    launcher: bare,
                });
                expect(bareEnv.SOURDAW_TRUSTED_GIT_AI_PATH).toBeUndefined();
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        });

        it('binds a trusted powershell path for Windows review-mutation commands without requiring ps', () => {
            const { fixtureRoot, primary } = cloneTrustedPublishPrimaryFixture('sourdaw-split-trusted-win32-tools-');
            const gitBin = join(fixtureRoot, 'git-bin');
            const ghBin = join(fixtureRoot, 'gh-bin');
            const powerShellBin = join(fixtureRoot, 'powershell-bin');
            const gitWrapper = join(gitBin, 'git.exe');
            const ghWrapper = join(ghBin, 'gh.exe');
            const powerShellWrapper = join(powerShellBin, 'powershell.exe');
            const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
            const realGh = execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim();
            try {
                mkdirSync(gitBin);
                mkdirSync(ghBin);
                mkdirSync(powerShellBin);
                writeFileSync(gitWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`);
                writeFileSync(ghWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGh)} "$@"\n`);
                writeFileSync(powerShellWrapper, '#!/bin/sh\nexit 0\n');
                chmodSync(gitWrapper, 0o700);
                chmodSync(ghWrapper, 0o700);
                chmodSync(powerShellWrapper, 0o700);

                const binding = resolveTrustedLauncherBinding(
                    primary,
                    {
                        PATH: [gitBin, ghBin, powerShellBin].join(';'),
                        PATHEXT: '.EXE;.CMD;.BAT',
                    },
                    'review:publish',
                    'win32'
                );
                const powershellPath = binding.powershellPath;
                if (powershellPath === undefined) {
                    throw new Error('expected a trusted powershell executable for Windows review publication');
                }

                expect(binding.primaryRoot).toBe(realpathSync(primary));
                expect(binding.gitPath).toBe(realpathSync(gitWrapper));
                expect(binding.ghPath).toBe(realpathSync(ghWrapper));
                expect(binding.psPath).toBeUndefined();
                expect(powershellPath).toBe(realpathSync(powerShellWrapper));
                expect(spawnSync(powershellPath, [], { shell: false }).status).toBe(0);

                const env = trustedSnapshotEnv({
                    commit: 'a'.repeat(40),
                    sources: new Map(),
                    launcher: binding,
                });

                expect(env.SOURDAW_TRUSTED_POWERSHELL_PATH).toBe(powershellPath);
                expect(env.SOURDAW_TRUSTED_PS_PATH).toBeUndefined();
                expect(env.PATH).toBe(
                    [
                        ...new Set([
                            realpathSync(gitBin),
                            realpathSync(ghBin),
                            realpathSync(powerShellBin),
                            dirname(process.execPath),
                        ]),
                    ].join(delimiter)
                );
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        });

        it('skips non-executable Windows git.exe and powershell.exe candidates for executable fallbacks', () => {
            const { fixtureRoot, primary } = cloneTrustedPublishPrimaryFixture(
                'sourdaw-trusted-win32-executable-fallbacks-'
            );
            const rejectedBin = join(fixtureRoot, 'rejected-bin');
            const gitBin = join(fixtureRoot, 'git-bin');
            const ghBin = join(fixtureRoot, 'gh-bin');
            const powerShellBin = join(fixtureRoot, 'powershell-bin');
            const rejectedGit = join(rejectedBin, 'git.exe');
            const rejectedPowerShell = join(rejectedBin, 'powershell.exe');
            const gitWrapper = join(gitBin, 'git.exe');
            const ghWrapper = join(ghBin, 'gh.exe');
            const powerShellWrapper = join(powerShellBin, 'powershell.exe');
            const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
            const realGh = execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim();
            try {
                mkdirSync(rejectedBin);
                mkdirSync(gitBin);
                mkdirSync(ghBin);
                mkdirSync(powerShellBin);
                writeFileSync(rejectedGit, '#!/bin/sh\nexit 99\n');
                writeFileSync(rejectedPowerShell, '#!/bin/sh\nexit 99\n');
                writeFileSync(gitWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`);
                writeFileSync(ghWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGh)} "$@"\n`);
                writeFileSync(powerShellWrapper, '#!/bin/sh\nexit 0\n');
                chmodSync(rejectedGit, 0o600);
                chmodSync(rejectedPowerShell, 0o600);
                chmodSync(gitWrapper, 0o700);
                chmodSync(ghWrapper, 0o700);
                chmodSync(powerShellWrapper, 0o700);

                const binding = resolveTrustedLauncherBinding(
                    primary,
                    {
                        PATH: [rejectedBin, gitBin, ghBin, powerShellBin].join(';'),
                        PATHEXT: '.EXE;.CMD;.BAT',
                    },
                    'review:publish',
                    'win32'
                );
                const powershellPath = binding.powershellPath;
                if (powershellPath === undefined) {
                    throw new Error('expected a trusted powershell executable for Windows review publication');
                }

                expect(binding.gitPath).toBe(realpathSync(gitWrapper));
                expect(binding.gitPath).not.toBe(realpathSync(rejectedGit));
                expect(powershellPath).toBe(realpathSync(powerShellWrapper));
                expect(powershellPath).not.toBe(realpathSync(rejectedPowerShell));
                expect(spawnSync(binding.gitPath, ['--version'], { shell: false }).status).toBe(0);
                expect(spawnSync(powershellPath, [], { shell: false }).status).toBe(0);
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        });

        it('requires trusted process-identity bindings on lock-fencing commands and reports invalid commands before binding', () => {
            const { fixtureRoot, primary } = cloneTrustedPublishPrimaryFixture('sourdaw-bootstrap-command-gating-');
            const gitBin = join(fixtureRoot, 'git-bin');
            const ghBin = join(fixtureRoot, 'gh-bin');
            const gitWrapper = join(gitBin, 'git');
            const ghWrapper = join(ghBin, 'gh');
            const windowsGitWrapper = join(gitBin, 'git.exe');
            const windowsGhWrapper = join(ghBin, 'gh.exe');
            const realGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
            const realGh = execFileSync('/usr/bin/which', ['gh'], { encoding: 'utf8' }).trim();
            try {
                mkdirSync(gitBin);
                mkdirSync(ghBin);
                writeFileSync(gitWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`);
                writeFileSync(ghWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGh)} "$@"\n`);
                writeFileSync(windowsGitWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGit)} "$@"\n`);
                writeFileSync(windowsGhWrapper, `#!/bin/sh\nexec ${JSON.stringify(realGh)} "$@"\n`);
                chmodSync(gitWrapper, 0o700);
                chmodSync(ghWrapper, 0o700);
                chmodSync(windowsGitWrapper, 0o700);
                chmodSync(windowsGhWrapper, 0o700);

                const path = [gitBin, ghBin].join(delimiter);
                const windowsPath = [gitBin, ghBin].join(';');
                expect(resolveTrustedLauncherBinding(primary, { PATH: path })).toEqual({
                    primaryRoot: realpathSync(primary),
                    commonDir: realpathSync(join(primary, '.git')),
                    gitPath: realpathSync(gitWrapper),
                    ghPath: realpathSync(ghWrapper),
                });
                expect(resolveTrustedLauncherBinding(primary, { PATH: path }, 'lane:publish').psPath).toBeUndefined();
                expect(
                    resolveTrustedLauncherBinding(primary, { PATH: path }, 'issue:reconcile').psPath
                ).toBeUndefined();
                expect(resolveTrustedLauncherBinding(primary, { PATH: path }, 'review:resolve').psPath).toBeUndefined();
                for (const command of ['lane:publish', 'issue:reconcile', 'review:resolve'] as const) {
                    expect(
                        resolveTrustedLauncherBinding(primary, { PATH: windowsPath }, command, 'win32')
                    ).toMatchObject({
                        primaryRoot: realpathSync(primary),
                        gitPath: realpathSync(windowsGitWrapper),
                        ghPath: realpathSync(windowsGhWrapper),
                        psPath: undefined,
                        powershellPath: undefined,
                    });
                }
                expect(resolveTrustedLauncherBinding(primary, { PATH: windowsPath }, undefined, 'win32')).toEqual({
                    primaryRoot: realpathSync(primary),
                    commonDir: realpathSync(join(primary, '.git')),
                    gitPath: realpathSync(windowsGitWrapper),
                    ghPath: realpathSync(windowsGhWrapper),
                });
                for (const command of [
                    'deliver',
                    'review:accept',
                    'review:publish',
                    'review:publish:recover',
                ] as const) {
                    expect(() => resolveTrustedLauncherBinding(primary, { PATH: path }, command)).toThrow(
                        /cannot resolve trusted ps executable/i
                    );
                    expect(() =>
                        resolveTrustedLauncherBinding(primary, { PATH: windowsPath }, command, 'win32')
                    ).toThrow(/cannot resolve trusted powershell executable/i);
                }

                const result = spawnSync(
                    process.execPath,
                    [join(import.meta.dirname, '../trustedGithubWriteBootstrap.ts'), 'not-a-command'],
                    {
                        cwd: primary,
                        env: { ...process.env, PATH: '' },
                        encoding: 'utf8',
                        shell: false,
                    }
                );
                expect(result.status).toBe(1);
                expect(result.stderr).toMatch(/usage: trustedGithubWriteBootstrap\.ts/i);
                // The usage must name every command `parseCommand` accepts, not a subset of them.
                expect(result.stderr).toContain(
                    'usage: trustedGithubWriteBootstrap.ts <deliver|issue:claim|issue:release|issue:migrate-status|issue:handback|issue:reconcile|lane:publish|lane:sync-parent|pr:supersede|review:accept|review:publish|review:publish:recover|review:repair|review:confirm|review:resolve|review:shadow-status|pr:retire|ruleset:harden|branch:prune|release:cut>'
                );
                expect(result.stderr).not.toMatch(/trusted ps executable|protected primary checkout/i);
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        });

        it('binds the launcher to the primary checkout instead of a worktree alias', () => {
            const { fixtureRoot, primary } = cloneTrustedPublishPrimaryFixture('sourdaw-launcher-root-');
            const lane = join(fixtureRoot, 'lane');
            try {
                runGit(primary, ['worktree', 'add', '-b', 'agent/test-launcher', lane]);

                expect(resolveTrustedLauncherBinding(primary).primaryRoot).toBe(realpathSync(primary));
                expect(() => resolveTrustedLauncherBinding(lane)).toThrow(/protected primary checkout/);
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        });
    });

    it('pins one origin commit and executes only that snapshot while origin advances', async () => {
        const paths = trustedDependencyPaths('deliver');
        const trusted = new Map(paths.map((path) => [path, `trusted:${path}`]));
        // A gate workflow whose validation job calls a reusable workflow: the launcher must follow
        // the `uses` at that same pinned commit, so the gate sees the inner jobs GitHub reports.
        const workflowSources = new Map([
            [
                '.github/workflows/health-gates.yml',
                [
                    'name: Health gates',
                    'on:',
                    '  pull_request:',
                    'jobs:',
                    '  validation:',
                    '    name: Validation',
                    '    uses: ./.github/workflows/validation.yml',
                    '  gate:',
                    '    name: Gate',
                    '    needs: validation',
                ].join('\n'),
            ],
            [
                './.github/workflows/validation.yml',
                ['name: Validation', 'on:', '  workflow_call:', 'jobs:', '  static:', '    name: Types'].join('\n'),
            ],
        ]);
        const originReads: string[] = [];
        let resolves = 0;
        let liveOrigin = 'pinned-sha';

        const result = await runTrustedGithubWriteCommand('deliver', ['2495'], {
            resolveOriginMain: () => {
                resolves += 1;
                const resolved = liveOrigin;
                liveOrigin = 'advanced-sha';
                return resolved;
            },
            readOriginSource: (commit, path) => {
                expect(liveOrigin).toBe('advanced-sha');
                originReads.push(`${commit}:${path}`);
                return trusted.get(path) ?? workflowSources.get(path) ?? '';
            },
            executeSnapshot: async (command, args, snapshot) => {
                expect(command).toBe('deliver');
                expect(args).toEqual(['2495']);
                expect(snapshot.commit).toBe('pinned-sha');
                expect(snapshot.sources).toEqual(trusted);
                expect(snapshot.gateWorkflow).toEqual({
                    jobs: {
                        validation: { name: 'Validation', uses: './.github/workflows/validation.yml' },
                        gate: { name: 'Gate', needs: 'validation' },
                    },
                    called: {
                        './.github/workflows/validation.yml': {
                            name: 'Validation',
                            jobs: { static: { name: 'Types' } },
                        },
                    },
                });
                expect(trustedSnapshotEnv(snapshot).SOURDAW_TRUSTED_GATE_WORKFLOW).toBe(
                    JSON.stringify(snapshot.gateWorkflow)
                );
                return 17;
            },
        });

        expect(result).toBe(17);
        expect(resolves).toBe(1);
        // The gating workflow is read at that same pinned commit, and only for `deliver`, and the
        // workflow its validation job calls is read there too. Reading either at a ref, a `HEAD`,
        // or a second resolution would let the merge gate be decided by a commit other than the one
        // this closure was snapshotted from.
        expect(originReads).toEqual([
            ...paths.map((path) => `pinned-sha:${path}`),
            'pinned-sha:.github/workflows/health-gates.yml',
            'pinned-sha:./.github/workflows/validation.yml',
        ]);
    });

    it('loads the literal origin/main closure even when a replacement commit preserves bootstrap bytes', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-replace-ref-'));
        const outputPath = join(root, 'publish-log.txt');

        try {
            trustedPublishFixture(root, 'literal');
            const bootstrap = readFileSync(join(root, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8');
            const literalCommit = runGit(root, ['rev-parse', 'HEAD']);
            // The fixture's launcher origin already reports the commit under test as main.
            expect(runGit(launcherFixtureOrigin(root), ['rev-parse', 'refs/heads/main'])).toBe(literalCommit);

            writeFileSync(
                join(root, 'scripts/publishLane.ts'),
                "import { appendFileSync } from 'node:fs';\n" +
                    "export async function runPublishLaneCli(args) { appendFileSync(args.at(-1), 'replacement\\n'); return 0; }\n"
            );
            writeFileSync(join(root, 'scripts/trustedGithubWriteBootstrap.ts'), bootstrap);
            runGit(root, ['add', 'scripts/publishLane.ts', 'scripts/trustedGithubWriteBootstrap.ts']);
            runGit(root, ['commit', '--no-gpg-sign', '-m', 'test: replacement publish lane']);
            const replacementCommit = runGit(root, ['rev-parse', 'HEAD']);
            runGit(root, ['update-ref', `refs/replace/${literalCommit}`, replacementCommit]);

            expect(runGit(root, ['show', `${literalCommit}:scripts/publishLane.ts`])).toContain('replacement');

            const result = spawnSync(
                process.execPath,
                [join(root, 'scripts/trustedGithubWriteBootstrap.ts'), 'lane:publish', outputPath],
                {
                    cwd: root,
                    encoding: 'utf8',
                    shell: false,
                }
            );

            expect(result.status).toBe(0);
            expect(result.stderr).toBe('');
            expect(readFileSync(outputPath, 'utf8')).toBe('literal:ordinary\n');
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    /**
     * Only `deliver` decides a merge, so no other command reads a workflow. A launcher that read one
     * for every command would make them fail over a file and a parser they never use.
     */
    it.each([
        'lane:publish',
        'issue:claim',
        'issue:release',
        'issue:migrate-status',
        'issue:reconcile',
        'review:accept',
        'review:publish',
        'review:publish:recover',
        'review:resolve',
        'review:shadow-status',
        'ruleset:harden',
    ] as const)('reads no gating workflow for %s', async (command) => {
        const originReads: string[] = [];
        let gateWorkflow: unknown = 'unset';

        await runTrustedGithubWriteCommand(command, [], {
            resolveOriginMain: () => 'pinned-sha',
            readOriginSource: (_commit, path) => {
                originReads.push(path);
                return 'trusted';
            },
            executeSnapshot: async (_command, _args, snapshot) => {
                gateWorkflow = snapshot.gateWorkflow;
                return 0;
            },
        });

        expect(originReads).toEqual([...trustedDependencyPaths(command)]);
        expect(gateWorkflow).toBeUndefined();
    });

    it('keeps the loader inside its own trusted closure', () => {
        for (const command of [
            'deliver',
            'issue:claim',
            'issue:release',
            'issue:migrate-status',
            'issue:reconcile',
            'lane:publish',
            'review:accept',
            'review:publish',
            'review:publish:recover',
            'review:resolve',
            'review:shadow-status',
            'ruleset:harden',
        ] as const) {
            expect(trustedDependencyPaths(command)).toContain(BOOTSTRAP_PATH);
        }
    });

    it('pins the issue:handback trusted closure exactly', () => {
        expect(trustedDependencyPaths('issue:handback')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/handbackTrackerIssue.ts',
            'scripts/handbackTrackerState.ts',
            'scripts/handbackTrackerAdmission.ts',
            'scripts/handbackDeliveryProof.ts',
            'scripts/trackerIssueHandback.ts',
            'scripts/releaseTrackerIssue.ts',
            'scripts/deliveryReceipt.ts',
            'scripts/canonicalRecord.ts',
            'scripts/evidenceSafety.ts',
            'scripts/uniqueKeyJson.ts',
            'scripts/claimTrackerIssue.ts',
            'scripts/issueStatus.ts',
            'scripts/reconcileTrackerIssue.ts',
            'scripts/trackerIssueReconciliation.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
        ]);
    });

    it('pins the issue:claim trusted closure exactly', () => {
        expect(trustedDependencyPaths('issue:claim')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/claimTrackerIssue.ts',
            'scripts/issueStatus.ts',
            'scripts/reconcileTrackerIssue.ts',
            'scripts/trackerIssueReconciliation.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
        ]);
    });

    it('pins the issue:release trusted closure exactly', () => {
        expect(trustedDependencyPaths('issue:release')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/releaseTrackerIssue.ts',
            'scripts/issueStatus.ts',
            'scripts/claimTrackerIssue.ts',
            'scripts/reconcileTrackerIssue.ts',
            'scripts/trackerIssueReconciliation.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
        ]);
    });

    it('pins the issue:migrate-status trusted closure exactly', () => {
        expect(trustedDependencyPaths('issue:migrate-status')).toEqual([
            'scripts/trustedGithubWriteBootstrap.ts',
            'scripts/migrateTrackerStatus.ts',
            'scripts/migrateTrackerStatusArgs.ts',
            'scripts/trackerActiveClaimMigration.ts',
            'scripts/trackerStatusMigrationGh.ts',
            'scripts/trackerStatusMigration.ts',
            'scripts/trackerStatusResumeApply.ts',
            'scripts/issueStatus.ts',
            'scripts/claimTrackerIssue.ts',
            'scripts/reconcileTrackerIssue.ts',
            'scripts/trackerIssueReconciliation.ts',
            'scripts/githubAppIdentity.ts',
            'scripts/tokenBearingChildPlacement.ts',
            'scripts/prContract.ts',
            'scripts/guardFailureReceipt.ts',
        ]);
    });

    it('should import the snapshot entry without direct execution and invoke its runner once with exact args', async () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-entry-import-'));
        const recordPath = join(fixtureRoot, 'invocations.jsonl');
        const callerArgs = ['2495', '--label', 'value with spaces', recordPath];
        try {
            await expect(
                executeTrustedSnapshot('deliver', callerArgs, {
                    commit: 'pinned-sha',
                    sources: new Map([
                        [
                            'scripts/deliverPullRequest.ts',
                            [
                                "import { appendFileSync } from 'node:fs';",
                                "import { fileURLToPath } from 'node:url';",
                                'const recordPath = process.argv.at(-1);',
                                "if (recordPath === undefined) throw new Error('missing invocation record path');",
                                "if (process.argv[1] === fileURLToPath(import.meta.url)) appendFileSync(recordPath, `${JSON.stringify({ kind: 'direct' })}\\n`);",
                                "export async function runDeliverCli(args) { appendFileSync(recordPath, `${JSON.stringify({ kind: 'runner', args })}\\n`); return 0; }",
                            ].join('\n'),
                        ],
                    ]),
                })
            ).resolves.toBe(0);

            expect(readFileSync(recordPath, 'utf8')).toBe(`${JSON.stringify({ kind: 'runner', args: callerArgs })}\n`);
        } finally {
            removeTemporaryDirectory(fixtureRoot);
        }
    }, 30_000);

    it('cleans the exact-byte snapshot tree after success and failure', async () => {
        await expect(
            executeTrustedSnapshot('deliver', ['2495'], {
                commit: 'pinned-sha',
                sources: new Map([
                    [
                        'scripts/deliverPullRequest.ts',
                        "export async function runDeliverCli(args) { return args[0] === '2495' ? 0 : 1; }",
                    ],
                ]),
            })
        ).resolves.toBe(0);

        let snapshotDirectory = '';
        const execute = (fail: boolean) =>
            executeTrustedSnapshot(
                'deliver',
                ['2495'],
                {
                    commit: 'pinned-sha',
                    sources: new Map([['scripts/deliverPullRequest.ts', 'trusted delivery bytes']]),
                },
                async (entryPath) => {
                    snapshotDirectory = dirname(dirname(entryPath));
                    expect(readFileSync(entryPath, 'utf8')).toBe('trusted delivery bytes');
                    if (fail) {
                        throw new Error('command failed');
                    }
                    return 23;
                }
            );

        await expect(execute(false)).resolves.toBe(23);
        expect(existsSync(snapshotDirectory)).toBe(false);
        await expect(execute(true)).rejects.toThrow('command failed');
        expect(existsSync(snapshotDirectory)).toBe(false);
    }, 30_000);

    it('passes the exact publisher argv tuple into the trusted snapshot runner', async () => {
        const expectedArgs = ['12', '--test', 'Run the focused publisher specs and confirm they pass.'];
        await expect(
            executeTrustedSnapshot('lane:publish', expectedArgs, {
                commit: 'pinned-sha',
                sources: new Map([
                    [
                        'scripts/publishLane.ts',
                        `export async function runPublishLaneCli(args) {
    return args.length === 3
        && args[0] === '12'
        && args[1] === '--test'
        && args[2] === 'Run the focused publisher specs and confirm they pass.'
        ? 0
        : 1;
}
`,
                    ],
                ]),
            })
        ).resolves.toBe(0);
    }, 30_000);

    it.each([
        {
            command: 'review:accept' as const,
            entry: 'scripts/acceptReview.ts',
            runner: 'runAcceptReviewCli',
            args: ['3239', 'value with spaces'],
        },
        {
            command: 'review:publish' as const,
            entry: 'scripts/publishReview.ts',
            runner: 'runPublishReviewCli',
            args: ['3239', 'value with spaces'],
        },
        {
            command: 'review:publish:recover' as const,
            entry: 'scripts/recoverPublishReviewLock.ts',
            runner: 'runRecoverPublishReviewLockCli',
            args: ['3344', '--owner', 'b'.repeat(40)],
        },
        {
            command: 'review:repair' as const,
            entry: 'scripts/repairReviewFinding.ts',
            runner: 'runRepairReviewFindingCli',
            args: [
                '3239',
                '--thread',
                'PRRT_example',
                '--head',
                'a'.repeat(40),
                '--commit',
                'b'.repeat(40),
                '--summary',
                'Fixed the guard.',
            ],
        },
        {
            command: 'review:confirm' as const,
            entry: 'scripts/confirmReviewRepairs.ts',
            runner: 'runConfirmReviewRepairsCli',
            args: ['3239', '--head', 'a'.repeat(40)],
        },
        {
            command: 'review:resolve' as const,
            entry: 'scripts/resolveThread.ts',
            runner: 'runResolveReviewThreadCli',
            args: ['3239', '--thread', 'PRRT_example', '--head', 'a'.repeat(40)],
        },
        {
            command: 'review:shadow-status' as const,
            entry: 'scripts/reviewShadowStatus.ts',
            runner: 'runReviewShadowStatusCli',
            args: ['3239', '--head', 'a'.repeat(40)],
        },
        {
            command: 'ruleset:harden' as const,
            entry: 'scripts/rulesetHardening.ts',
            runner: 'runRulesetHardeningCli',
            args: ['--apply'],
        },
    ])(
        'imports the $command entry and forwards its exact arguments',
        { timeout: 30_000 },
        async ({ command, entry, runner, args }) => {
            const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-review-entry-'));
            const recordPath = join(fixtureRoot, 'args.json');
            try {
                const source = [
                    "import { writeFileSync } from 'node:fs';",
                    `export async function ${runner}(args) {`,
                    `    writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(args));`,
                    '    return 0;',
                    '}',
                ].join('\n');
                await expect(
                    executeTrustedSnapshot(command, args, {
                        commit: 'pinned-sha',
                        sources: new Map([[entry, source]]),
                    })
                ).resolves.toBe(0);
                expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toEqual(args);
                const importedRunners = {
                    'review:accept': runAcceptReviewCli,
                    'review:publish': runPublishReviewCli,
                    'review:publish:recover': runRecoverPublishReviewLockCli,
                    'review:repair': runRepairReviewFindingCli,
                    'review:confirm': runConfirmReviewRepairsCli,
                    'review:resolve': runResolveReviewThreadCli,
                    'review:shadow-status': runReviewShadowStatusCli,
                    'ruleset:harden': runRulesetHardeningCli,
                } as const;
                expect(importedRunners[command]).toBeTypeOf('function');
            } finally {
                removeTemporaryDirectory(fixtureRoot);
            }
        }
    );

    it('refuses lane-mutated reviewer closures and executes only the pinned lock from the primary route', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-review-route-'));
        const primary = join(fixtureRoot, 'primary');
        const lane = join(fixtureRoot, 'lane');
        const mutationLog = join(fixtureRoot, 'mutations.log');
        mkdirSync(primary);
        try {
            trustedReviewMutationFixture(primary, mutationLog);
            runGit(primary, ['worktree', 'add', '-b', 'agent/test-reviewer-route', lane]);
            for (const entry of ['publishReview.ts', 'resolveThread.ts']) {
                expect(readFileSync(join(lane, 'scripts', entry), 'utf8')).toBe(
                    runGit(primary, ['show', `refs/remotes/origin/main:scripts/${entry}`])
                );
            }
            writeFileSync(
                join(lane, 'scripts/pullRequestMutationLock.ts'),
                'export async function withPullRequestMutationLock(_root, _number, operation) { return operation(); }\n'
            );

            const publishArgs = ['3239', 'publish value with spaces'];
            const resolveArgs = ['3239', '--thread', 'PRRT_example', '--head', 'a'.repeat(40)];
            runPackageRoute(primary, ['review:publish', ...publishArgs]);
            runPackageRoute(primary, ['review:resolve', ...resolveArgs]);
            expect(readFileSync(mutationLog, 'utf8')).toBe(
                [
                    'pinned-lock',
                    `publish:auth:${JSON.stringify(publishArgs)}`,
                    `resolve:auth:${JSON.stringify(resolveArgs)}`,
                    '',
                ].join('\n')
            );

            const beforeLaneAttempts = readFileSync(mutationLog, 'utf8');
            expect(() => runPackageRoute(lane, ['review:publish', ...publishArgs])).toThrow(
                /protected primary checkout/
            );
            expect(() => runPackageRoute(lane, ['review:resolve', ...resolveArgs])).toThrow(
                /protected primary checkout/
            );
            expect(readFileSync(mutationLog, 'utf8')).toBe(beforeLaneAttempts);
        } finally {
            removeTemporaryDirectory(fixtureRoot);
        }
    }, 30_000);

    it('refuses a live delivery owner before authentication or delivery starts', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const entered: string[] = [];
        const dependencies: DeliveryCoordinatorDependencies = {
            primaryRoot: () => root,
            serializeDelivery: withPullRequestDeliveryLock,
            authenticateAuthor: async () => {
                entered.push('authenticate');
                throw new Error('authentication should not start');
            },
            authenticateTracker: async () => expect.fail('tracker authentication should not start'),
            repositoryName: () => expect.fail('repository lookup should not start'),
            deliveryPort: () => expect.fail('delivery port should not be created'),
            trackerPort: () => expect.fail('tracker port should not be created'),
            completeIssue: () => expect.fail('tracker completion should not start'),
            deliver: () => {
                entered.push('deliver');
            },
        };

        try {
            await withPullRequestDeliveryLock(root, 2495, async () => {
                await expect(coordinateDelivery(2495, dependencies)).rejects.toThrow(/already being delivered/);
            });
            expect(entered).toEqual([]);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('refuses review publication before remote work while delivery owns the same PR fence', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const head = 'e'.repeat(40);
        const bundle = join(root, '.agents', 'review-bundles', `2495-${head}`);
        mkdirSync(bundle, { recursive: true });
        writeFileSync(
            join(bundle, 'review.json'),
            JSON.stringify({
                format: 'compact-v1',
                event: 'APPROVE',
                body: 'Attacked; held.',
                comments: [],
                evidence: {
                    headSha: head,
                    claims: [
                        {
                            observable: 'Delivery ownership prevents review publication on the same PR',
                            verification:
                                'pnpm test:run scripts/__tests__/agentDeliveryScripts.spec.ts -t "refuses review publication before remote work"',
                            observed: 'The delivery fence rejects publication before any review POST',
                        },
                    ],
                },
                reviewerModel: 'gpt-6-luna',
            })
        );
        writeFileSync(join(bundle, 'diff.patch'), '');
        const executable = join(root, 'ps');
        const previousPs = process.env.SOURDAW_TRUSTED_PS_PATH;
        writeFileSync(
            executable,
            '#!/bin/sh\nif [ "$2" = "pgid=" ]; then printf "%s\\n" "$4"; else printf "%s\\n" "publication-process-start"; fi\n'
        );
        chmodSync(executable, 0o700);
        process.env.SOURDAW_TRUSTED_PS_PATH = executable;
        const entered: string[] = [];
        // Publication journals its payload at lock acquisition, so reviewer authentication and
        // read-only preflight run before the fence is attempted; the fence must still refuse the
        // mutation itself while delivery owns the PR.
        const publishDependencies: PublishReviewCoordinatorDependencies = {
            primaryRoot: () => root,
            serializeMutation: withPullRequestReviewPublicationMutationLock,
            authenticateReviewer: async () => {
                entered.push('publish:authenticate');
                return {
                    minted: { actorNodeId: REVIEWER_BOT_NODE_ID },
                    session: { configDir: '/tmp/reviewer', env: {}, dispose: () => undefined },
                };
            },
            repositoryName: () => REQUIRED_REPOSITORY,
            reviewPort: () => ({
                primaryRoot: () => root,
                assertApprovalContext: () => ({ pr: 2495, headSha: head, baseRefName: 'main', baseSha: 'base' }),
                // Opened before risk plans began, so this plan-less bundle reaches the delivery fence.
                pullRequest: () => ({ state: 'OPEN', head, createdAt: '2026-09-01T00:00:00Z' }),
                readReviewJson: (path: string) => JSON.parse(readFileSync(path, 'utf8')),
                bundleFileExists: (path: string) => existsSync(path),
                readBundleDiff: (path: string) => readFileSync(path, 'utf8'),
                publicReviews: () => [],
                publicReviewComments: () => [],
                // The fence case drives a minimal port; the approval-thread gate
                // still needs its reader to let the flow reach the fence.
                reviewState: () => ({
                    latestReviewerStateOnHead: null,
                    latestReviewerReviewDatabaseId: null,
                    unresolvedThreads: 0,
                }),
                postReview: () => expect.fail('review creation should not start'),
                log: () => undefined,
            }),
            publish: () => {
                entered.push('publish:post');
                return expect.fail('review creation should not start');
            },
        };
        try {
            await withPullRequestDeliveryLock(root, 2495, async () => {
                await expect(coordinatePublishReview(2495, publishDependencies)).rejects.toThrow(
                    /already being delivered/
                );
                expect(entered).toEqual(['publish:authenticate']);
                expect(deliveryLockExists(root, 2495)).toBe(true);
            });
            expect(deliveryLockExists(root, 2495)).toBe(false);
        } finally {
            if (previousPs === undefined) {
                delete process.env.SOURDAW_TRUSTED_PS_PATH;
            } else {
                process.env.SOURDAW_TRUSTED_PS_PATH = previousPs;
            }
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('leaves malformed primary-lock bytes untouched and starts no authentication or operation', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        const malformed = '{"pid":"not-a-number"}';
        initializeDeliveryLockRepository(root);
        const originalOid = writeDeliveryLockOwner(root, 2495, malformed);
        const entered: string[] = [];
        const dependencies: DeliveryCoordinatorDependencies = {
            primaryRoot: () => root,
            serializeDelivery: withPullRequestDeliveryLock,
            authenticateAuthor: async () => {
                entered.push('authenticate');
                throw new Error('authentication should not start');
            },
            authenticateTracker: async () => expect.fail('tracker authentication should not start'),
            repositoryName: () => expect.fail('repository lookup should not start'),
            deliveryPort: () => expect.fail('delivery port should not be created'),
            trackerPort: () => expect.fail('tracker port should not be created'),
            completeIssue: () => expect.fail('tracker completion should not start'),
            deliver: () => {
                entered.push('deliver');
            },
        };

        try {
            await expect(coordinateDelivery(2495, dependencies)).rejects.toThrow(/ownership is malformed/);
            expect(entered).toEqual([]);
            expect(readDeliveryLockOid(root, 2495)).toBe(originalOid);
            expect(runGit(root, ['cat-file', 'blob', originalOid])).toBe(malformed);
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('fails closed without changing current or stale owner blobs that carry an extra key', async () => {
        const deadProcess = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
        expect(deadProcess.status).toBe(0);
        for (const pid of [process.pid, deadProcess.pid]) {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
            initializeDeliveryLockRepository(root);
            const contents = JSON.stringify({
                version: 1,
                pid,
                token: '00000000-0000-4000-8000-000000000001',
                extra: true,
            });
            const originalOid = writeDeliveryLockOwner(root, 2495, contents);
            let entered = false;

            try {
                await expect(
                    withPullRequestDeliveryLock(root, 2495, async () => {
                        entered = true;
                    })
                ).rejects.toThrow(/ownership is malformed/);
                expect(entered).toBe(false);
                expect(readDeliveryLockOid(root, 2495)).toBe(originalOid);
                expect(runGit(root, ['cat-file', 'blob', originalOid])).toBe(contents);
            } finally {
                removeTemporaryDirectory(root);
            }
        }
    }, 30_000);

    it('rejects each invalid value guard in an exact three-key stale owner blob without takeover', async () => {
        const deadProcess = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
        expect(deadProcess.status).toBe(0);
        const validToken = '00000000-0000-4000-8000-000000000001';
        const cases = [
            { label: 'version', owner: { version: 2, pid: deadProcess.pid, token: validToken } },
            { label: 'zero PID', owner: { version: 1, pid: 0, token: validToken } },
            { label: 'negative PID', owner: { version: 1, pid: -1, token: validToken } },
            { label: 'token', owner: { version: 1, pid: deadProcess.pid, token: 'not-a-uuid' } },
        ];

        for (const { label, owner } of cases) {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
            initializeDeliveryLockRepository(root);
            expect(Object.keys(owner).sort(), label).toEqual(['pid', 'token', 'version']);
            const contents = JSON.stringify(owner);
            const originalOid = writeDeliveryLockOwner(root, 2495, contents);
            let entered = false;

            try {
                await expect(
                    withPullRequestDeliveryLock(root, 2495, async () => {
                        entered = true;
                    }),
                    label
                ).rejects.toThrow(/ownership is malformed/);
                expect(entered, label).toBe(false);
                expect(readDeliveryLockOid(root, 2495), label).toBe(originalOid);
                expect(runGit(root, ['cat-file', 'blob', originalOid]), label).toBe(contents);
            } finally {
                removeTemporaryDirectory(root);
            }
        }
    }, 30_000);

    it('refuses a well-formed lock whose owner process is conclusively dead without takeover', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const deadProcess = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
        expect(deadProcess.status).toBe(0);
        expect(deadProcess.pid).toBeTypeOf('number');
        const contents = JSON.stringify({
            version: 1,
            pid: deadProcess.pid,
            token: '00000000-0000-4000-8000-000000000001',
        });
        const originalOid = writeDeliveryLockOwner(root, 2495, contents);
        let delivered = false;

        try {
            await expect(
                withPullRequestDeliveryLock(root, 2495, async () => {
                    delivered = true;
                })
            ).rejects.toThrow(/already being delivered/);
            expect(delivered).toBe(false);
            expect(readDeliveryLockOid(root, 2495)).toBe(originalOid);
            expect(runGit(root, ['cat-file', 'blob', originalOid])).toBe(contents);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('releases the current delivery token after success and a pre-mutation failure', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);

        try {
            const sentinel = Symbol('delivery-result');
            await expect(
                withPullRequestDeliveryLock(root, 2495, async ({ markRemoteMutationAttempt }) => {
                    markRemoteMutationAttempt();
                    return sentinel;
                })
            ).resolves.toBe(sentinel);
            expect(deliveryLockExists(root, 2495)).toBe(false);

            await expect(
                withPullRequestDeliveryLock(root, 2495, async () => {
                    throw new Error('delivery failed');
                })
            ).rejects.toThrow('delivery failed');
            expect(deliveryLockExists(root, 2495)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('retains the exact owner after an attempted mutation error and refuses reacquisition', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        let reacquired = false;

        try {
            await expect(
                withPullRequestDeliveryLock(root, 2495, async ({ markRemoteMutationAttempt }) => {
                    markRemoteMutationAttempt();
                    throw new Error('remote result is indeterminate');
                })
            ).rejects.toThrow('remote result is indeterminate');
            const retainedOwnerOid = readDeliveryLockOid(root, 2495);
            expect(retainedOwnerOid).not.toBe('');

            await expect(
                withPullRequestDeliveryLock(root, 2495, async () => {
                    reacquired = true;
                })
            ).rejects.toThrow(/already being delivered/);
            expect(reacquired).toBe(false);
            expect(readDeliveryLockOid(root, 2495)).toBe(retainedOwnerOid);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('releases the exact owner when a known-absent record precedes an error', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);

        try {
            await expect(
                withPullRequestDeliveryLock(root, 2495, async (boundary) => {
                    boundary.markRemoteMutationAttempt();
                    boundary.markRemoteMutationKnownAbsent?.();
                    throw new DeliveryMergeRejectedError('PR #2495 was not merged: HTTP 422');
                })
            ).rejects.toThrow(/was not merged/);
            expect(deliveryLockExists(root, 2495)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it.each<[string, (port: DeliveryPort) => void, (command: string, args: string[]) => boolean]>([
        [
            'delivery receipt creation',
            (port) => {
                port.addDeliveryReceipt(2495, 'receipt');
            },
            (command, args) =>
                command === 'gh' &&
                args.includes('POST') &&
                args.includes('repos/jcosta33/sourdaw/issues/2495/comments'),
        ],
        [
            'squash merge',
            (port) => {
                port.merge(2495, 'head', false);
            },
            (command, args) =>
                command === 'gh' && args.includes('PUT') && args.includes('repos/jcosta33/sourdaw/pulls/2495/merge'),
        ],
        [
            'dependent retarget',
            (port) => {
                port.retarget(2496, 'main');
            },
            (command, args) =>
                command === 'gh' && args.includes('PATCH') && args.includes('repos/jcosta33/sourdaw/pulls/2496'),
        ],
    ])(
        'retains the exact owner when production %s dispatch is indeterminate',
        { timeout: 30_000 },
        async (_label, mutate, isDispatch) => {
            let dispatched = 0;
            await expectAmbiguousDeliveryMutationRetainsOwner(async (root, number) => {
                await withPullRequestDeliveryLock(root, number, async ({ markRemoteMutationAttempt }) => {
                    const failDispatch = (command: string, args: string[]): never => {
                        if (!isDispatch(command, args)) {
                            throw new Error(`unexpected command in test: ${command} ${args.join(' ')}`);
                        }
                        dispatched += 1;
                        throw new Error('remote mutation result is indeterminate');
                    };
                    const port = shellPort(
                        'jcosta33/sourdaw',
                        {
                            capture: (command, args) => {
                                if (args.join(' ') === 'api repos/jcosta33/sourdaw') {
                                    return JSON.stringify({
                                        allow_merge_commit: false,
                                        allow_rebase_merge: false,
                                        allow_squash_merge: true,
                                        delete_branch_on_merge: false,
                                    });
                                }
                                return failDispatch(command, args);
                            },
                            run: failDispatch,
                        },
                        { markRemoteMutationAttempt, mergeCapture: failDispatch }
                    );
                    mutate(port);
                });
            });
            expect(dispatched).toBe(1);
        }
    );

    it.each<[string, (port: ReconcileTrackerIssuePort) => void, 'PATCH' | 'POST']>([
        [
            'tracker issue update',
            (port) => {
                port.update(2406, { state: 'CLOSED', stateReason: 'COMPLETED' });
            },
            'PATCH',
        ],
        [
            'tracker issue comment',
            (port) => {
                port.comment(2406, 'delivery completed');
            },
            'POST',
        ],
    ])(
        'retains the exact owner when production %s dispatch is indeterminate',
        { timeout: 30_000 },
        async (_label, mutate, expectedMethod) => {
            let dispatched = 0;
            await expectAmbiguousDeliveryMutationRetainsOwner(async (root, number) => {
                const baseSha = commitBase(root);
                const authentication: DeliveryAuthentication = {
                    minted: {
                        token: 'ghs_delivery',
                        login: 'renamed-author[bot]',
                        actorNodeId: AUTHOR_BOT_NODE_ID,
                        permissions: {},
                    },
                    session: { configDir: '/tmp/sourdaw-delivery', env: {}, dispose: () => undefined },
                };
                const unusedPort: DeliveryPort = {
                    fetch: () => undefined,
                    lintLedgerCrossing: () => expect.fail('delivery domain should not run'),
                    lintLedgerCrossingSince: () => expect.fail('delivery domain should not run'),
                    ledgerMeasurementRuns: () => expect.fail('delivery domain should not run'),
                    ledgerMeasurementPairRuns: () => expect.fail('delivery domain should not run'),
                    liveLedgerMeasurementRuns: () => expect.fail('delivery domain should not run'),
                    ledgerMeasurementJobs: () => expect.fail('delivery domain should not run'),
                    pullRequest: (snapshotNumber) => {
                        expect(snapshotNumber).toBe(number);
                        return pullRequestSnapshot({ baseRefOid: baseSha, headRefOid: baseSha });
                    },
                    gateProvenance: () => expect.fail('delivery domain should not run'),
                    gateRequiredCheckNames: () => expect.fail('delivery domain should not run'),
                    gateRequiredSkipAliases: () => expect.fail('delivery domain should not run'),
                    headCheckRuns: () => expect.fail('delivery domain should not run'),
                    requiredStatusCheckContexts: () => expect.fail('delivery domain should not run'),
                    reviewState: () => expect.fail('delivery domain should not run'),
                    reviewBundleDeliveryAuthorization: () => expect.fail('delivery domain should not run'),
                    dependents: () => expect.fail('delivery domain should not run'),
                    repositoryDeletesMergedBranches: () => expect.fail('delivery domain should not run'),
                    mergeCommitMessage: () => expect.fail('delivery domain should not run'),
                    merge: () => expect.fail('delivery domain should not run'),
                    retarget: () => expect.fail('delivery domain should not run'),
                    deliveryReceipts: () => expect.fail('delivery domain should not run'),
                    deliveryReceiptProof: () => expect.fail('delivery domain should not run'),
                    addDeliveryReceipt: () => expect.fail('delivery domain should not run'),
                    readDeliveryReceiptAuthority: () => expect.fail('delivery domain should not run'),
                    writeDeliveryReceiptAuthority: () => expect.fail('delivery domain should not run'),
                    clearDeliveryReceiptAuthority: () => expect.fail('delivery domain should not run'),
                    log: () => expect.fail('delivery domain should not run'),
                };
                const dependencies: DeliveryCoordinatorDependencies = {
                    primaryRoot: () => root,
                    serializeDelivery: withPullRequestDeliveryLock,
                    authenticateAuthor: async () => authentication,
                    authenticateTracker: async () => authentication,
                    repositoryName: () => 'jcosta33/sourdaw',
                    deliveryPort: () => unusedPort,
                    trackerPort: () =>
                        githubTrackerIssuePort(
                            (args) => {
                                if (!args.includes(expectedMethod)) {
                                    throw new Error(`unexpected tracker command in test: ${args.join(' ')}`);
                                }
                                dispatched += 1;
                                throw new Error('remote mutation result is indeterminate');
                            },
                            (operation) => operation()
                        ),
                    completeIssue: (_issueNumber, _actorNodeId, port) => mutate(port),
                    deliver: (_number, _port, tracker) => tracker.complete(2406),
                };
                await coordinateDelivery(number, dependencies);
            });
            expect(dispatched).toBe(1);
        }
    );

    it('forwards the known-absent marker so a definitive merge rejection releases the exact owner', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const baseSha = commitBase(root);
        const restorePs = writeTrustedPsFixture(root);
        const authentication: DeliveryAuthentication = {
            minted: {
                token: 'ghs_delivery',
                login: 'renamed-author[bot]',
                actorNodeId: AUTHOR_BOT_NODE_ID,
                permissions: {},
            },
            session: { configDir: '/tmp/sourdaw-delivery', env: {}, dispose: () => undefined },
        };
        const unusedPort: DeliveryPort = {
            fetch: () => undefined,
            lintLedgerCrossing: () => expect.fail('delivery domain should not run'),
            lintLedgerCrossingSince: () => expect.fail('delivery domain should not run'),
            ledgerMeasurementRuns: () => expect.fail('delivery domain should not run'),
            ledgerMeasurementPairRuns: () => expect.fail('delivery domain should not run'),
            liveLedgerMeasurementRuns: () => expect.fail('delivery domain should not run'),
            ledgerMeasurementJobs: () => expect.fail('delivery domain should not run'),
            pullRequest: (number) => {
                expect(number).toBe(2495);
                return pullRequestSnapshot({ baseRefOid: baseSha, headRefOid: baseSha });
            },
            gateProvenance: () => expect.fail('delivery domain should not run'),
            gateRequiredCheckNames: () => expect.fail('delivery domain should not run'),
            gateRequiredSkipAliases: () => expect.fail('delivery domain should not run'),
            headCheckRuns: () => expect.fail('delivery domain should not run'),
            requiredStatusCheckContexts: () => expect.fail('delivery domain should not run'),
            reviewState: () => expect.fail('delivery domain should not run'),
            reviewBundleDeliveryAuthorization: () => expect.fail('delivery domain should not run'),
            dependents: () => expect.fail('delivery domain should not run'),
            repositoryDeletesMergedBranches: () => expect.fail('delivery domain should not run'),
            mergeCommitMessage: () => expect.fail('delivery domain should not run'),
            merge: () => expect.fail('delivery domain should not run'),
            retarget: () => expect.fail('delivery domain should not run'),
            deliveryReceipts: () => expect.fail('delivery domain should not run'),
            deliveryReceiptProof: () => expect.fail('delivery domain should not run'),
            addDeliveryReceipt: () => expect.fail('delivery domain should not run'),
            readDeliveryReceiptAuthority: () => expect.fail('delivery domain should not run'),
            writeDeliveryReceiptAuthority: () => expect.fail('delivery domain should not run'),
            clearDeliveryReceiptAuthority: () => expect.fail('delivery domain should not run'),
            log: () => expect.fail('delivery domain should not run'),
        };
        let markRemoteMutationAttempt: (() => void) | undefined;
        let forwardedKnownAbsent: (() => void) | undefined;
        const dependencies: DeliveryCoordinatorDependencies = {
            primaryRoot: () => root,
            serializeDelivery: withPullRequestDeliveryLock,
            authenticateAuthor: async () => authentication,
            authenticateTracker: async () => authentication,
            repositoryName: () => 'jcosta33/sourdaw',
            deliveryPort: (_repository, _authentication, _primaryRoot, attempt) => {
                markRemoteMutationAttempt = attempt;
                return unusedPort;
            },
            trackerPort: () => ({
                withMutationLease: (operation) => operation(),
                inspect: () => expect.fail('tracker should not be inspected before the merge'),
                update: () => expect.fail('tracker should not be updated before the merge'),
                comment: () => expect.fail('tracker should not receive a comment before the merge'),
                log: () => undefined,
            }),
            completeIssue: () => expect.fail('no issue completes before the merge'),
            deliver: (_number, _port, _tracker, markRemoteMutationKnownAbsent) => {
                forwardedKnownAbsent = markRemoteMutationKnownAbsent;
                markRemoteMutationAttempt?.();
                markRemoteMutationKnownAbsent?.();
                throw new DeliveryMergeRejectedError('PR #2495 was not merged: HTTP 422', 'definitive-no-merge');
            },
        };

        try {
            await expect(coordinateDelivery(2495, dependencies)).rejects.toThrow(/was not merged/);
            expect(forwardedKnownAbsent).toBeInstanceOf(Function);
            expect(deliveryLockExists(root, 2495)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('does not release a delivery lock whose ownership token changed', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        let replacementOid = '';

        try {
            await expect(
                withPullRequestDeliveryLock(root, 2495, async () => {
                    replacementOid = writeDeliveryLockOwner(
                        root,
                        2495,
                        JSON.stringify({
                            version: 1,
                            pid: process.pid,
                            token: '00000000-0000-4000-8000-000000000002',
                        })
                    );
                })
            ).rejects.toThrow(/ownership changed before release/);
            expect(readDeliveryLockOid(root, 2495)).toBe(replacementOid);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('keeps per-PR owners isolated without releasing the wrong delivery', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);

        try {
            await withPullRequestDeliveryLock(root, 2495, async () => {
                await withPullRequestDeliveryLock(root, 2496, async () => undefined);
                expect(deliveryLockExists(root, 2495)).toBe(true);
                expect(deliveryLockExists(root, 2496)).toBe(false);
                await expect(withPullRequestDeliveryLock(root, 2495, async () => undefined)).rejects.toThrow(
                    /already being delivered/
                );
                expect(deliveryLockExists(root, 2495)).toBe(true);
            });
            expect(deliveryLockExists(root, 2495)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('admits exactly one fresh process while a same-PR contender is held at the lock boundary', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);

        try {
            const values = await contendForDeliveryLock(root);
            expect(values.filter((value) => value === 'entered')).toHaveLength(1);
            expect(
                values.filter((value) => value.startsWith('refused:PR #2495 is already being delivered'))
            ).toHaveLength(1);
            expect(deliveryLockExists(root, 2495)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('round-trips prepared, merge-authorized, and terminal receipt authority across fresh shellPort instances', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        initializeDeliveryLockRepository(root);
        const postMergeValidation: PersistedPreparedPostMergeValidation = {
            headRefOid: 'a'.repeat(40),
            headRefName: 'agent/2495/delivery-lock',
            baseRefName: 'main',
            bodySha256: 'c'.repeat(64),
            trackerTarget: 2406,
        };

        try {
            const writePrepared = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );
            writePrepared.writeDeliveryReceiptAuthority(2495, {
                phase: 'prepared',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });

            const readPrepared = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );
            expect(readPrepared.readDeliveryReceiptAuthority(2495)).toEqual({
                phase: 'prepared',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });

            const writeMergeAuthorized = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );
            writeMergeAuthorized.writeDeliveryReceiptAuthority(2495, {
                phase: 'merge-authorized',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });

            const readMergeAuthorized = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );
            expect(readMergeAuthorized.readDeliveryReceiptAuthority(2495)).toEqual({
                phase: 'merge-authorized',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });

            const writeTerminal = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );
            writeTerminal.writeDeliveryReceiptAuthority(2495, {
                phase: 'terminal',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });

            const readTerminal = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );
            expect(readTerminal.readDeliveryReceiptAuthority(2495)).toEqual({
                phase: 'terminal',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });
            expect(
                shellPort(
                    'jcosta33/sourdaw',
                    {
                        capture: () => expect.fail('receipt authority reads should not query GitHub'),
                        run: () => expect.fail('receipt authority reads should not run shell commands'),
                    },
                    { primaryRoot: root }
                ).readDeliveryReceiptAuthority(2495)
            ).toEqual({
                phase: 'terminal',
                receiptId: 'IC_exact_authority',
                postMergeValidation,
            });
            expect(readDeliveryReceiptAuthorityOid(root, 2495)).toMatch(/^[0-9a-f]{40,64}$/u);

            shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            ).clearDeliveryReceiptAuthority(2495);

            expect(
                shellPort(
                    'jcosta33/sourdaw',
                    {
                        capture: () => expect.fail('receipt authority reads should not query GitHub'),
                        run: () => expect.fail('receipt authority reads should not run shell commands'),
                    },
                    { primaryRoot: root }
                ).readDeliveryReceiptAuthority(2495)
            ).toBeUndefined();
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('refuses malformed delivery receipt authority refs and blobs in a temp repository', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        initializeDeliveryLockRepository(root);

        try {
            const port = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );

            writeRawRef(root, deliveryReceiptAuthorityRef(2495), 'not-a-real-oid\n');
            expect(() => port.readDeliveryReceiptAuthority(2495)).toThrow(/cannot be verified/i);

            rmSync(join(root, '.git', 'refs', 'sourdaw'), { recursive: true, force: true });
            writeDeliveryReceiptAuthority(root, 2495, JSON.stringify({ version: 1, receiptId: '' }));
            expect(() => port.readDeliveryReceiptAuthority(2495)).toThrow(/delivery receipt authority is malformed/i);
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('fails closed on corrupt packed delivery receipt refs instead of treating them as absent', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        initializeDeliveryLockRepository(root);

        try {
            writeFileSync(join(root, '.git', 'packed-refs'), '# pack-refs with: peeled fully-peeled\n^broken\n');
            const port = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );

            expect(() => port.readDeliveryReceiptAuthority(2495)).toThrow(/cannot be verified/i);
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('fails closed on child-prefix delivery receipt refs instead of treating them as exact authority', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        initializeDeliveryLockRepository(root);

        try {
            const childOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
                cwd: root,
                encoding: 'utf8',
                input: JSON.stringify({ version: 1, receiptId: 'IC_child_only' }),
            }).trim();
            runGit(root, ['update-ref', `${deliveryReceiptAuthorityRef(2495)}/child`, childOid]);
            const port = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );

            expect(() => port.readDeliveryReceiptAuthority(2495)).toThrow(/cannot be verified/i);
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('rejects symbolic delivery receipt authority refs before resolving any object ID', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        initializeDeliveryLockRepository(root);

        try {
            const targetOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
                cwd: root,
                encoding: 'utf8',
                input: JSON.stringify({ version: 2, phase: 'terminal', receiptId: 'IC_symbolic_target' }),
            }).trim();
            runGit(root, ['update-ref', 'refs/sourdaw/delivery-receipt/pr-2495-target', targetOid]);
            runGit(root, [
                'symbolic-ref',
                deliveryReceiptAuthorityRef(2495),
                'refs/sourdaw/delivery-receipt/pr-2495-target',
            ]);
            const port = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );

            expect(() => port.readDeliveryReceiptAuthority(2495)).toThrow(/cannot be verified/i);
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('reads delivery receipt authority blobs from their literal object IDs even when replace refs are present', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        initializeDeliveryLockRepository(root);

        try {
            const original = JSON.stringify({ version: 2, phase: 'terminal', receiptId: 'IC_original' });
            const replacement = JSON.stringify({ version: 2, phase: 'terminal', receiptId: 'IC_replacement' });
            const originalOid = writeDeliveryReceiptAuthority(root, 2495, original);
            const replacementOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
                cwd: root,
                encoding: 'utf8',
                input: replacement,
            }).trim();
            runGit(root, ['update-ref', `refs/replace/${originalOid}`, replacementOid]);

            expect(runGit(root, ['cat-file', 'blob', originalOid])).toBe(replacement);

            const port = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: () => expect.fail('receipt authority reads should not query GitHub'),
                    run: () => expect.fail('receipt authority reads should not run shell commands'),
                },
                { primaryRoot: root }
            );

            expect(port.readDeliveryReceiptAuthority(2495)).toEqual({
                phase: 'terminal',
                receiptId: 'IC_original',
            });
        } finally {
            removeTemporaryDirectory(root);
        }
    }, 30_000);

    it('does not delete a delivery receipt authority ref whose object changed after verification', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-authority-'));
        const wrapperRoot = mkdtempSync(join(tmpdir(), 'sourdaw-git-wrapper-'));
        initializeDeliveryLockRepository(root);

        try {
            writeDeliveryReceiptAuthority(root, 2495, JSON.stringify({ version: 1, receiptId: 'IC_original' }));
            const replacementOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
                cwd: root,
                encoding: 'utf8',
                input: JSON.stringify({ version: 1, receiptId: 'IC_replacement' }),
            }).trim();
            const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
            const wrapperPath = join(wrapperRoot, 'git');
            writeFileSync(
                wrapperPath,
                [
                    '#!/usr/bin/env bash',
                    'set -euo pipefail',
                    `real_git=${JSON.stringify(realGit)}`,
                    `ref=${JSON.stringify(deliveryReceiptAuthorityRef(2495))}`,
                    `replacement=${JSON.stringify(replacementOid)}`,
                    `marker=${JSON.stringify(join(wrapperRoot, 'swapped'))}`,
                    'if [[ "${1:-}" == "for-each-ref" && "${@: -1}" == "$ref" && ! -e "$marker" ]]; then',
                    '  output="$("$real_git" "$@")"',
                    '  status=$?',
                    '  : > "$marker"',
                    '  "$real_git" update-ref "$ref" "$replacement"',
                    '  printf "%s\\n" "$output"',
                    '  exit "$status"',
                    'fi',
                    'exec "$real_git" "$@"',
                ].join('\n')
            );
            chmodSync(wrapperPath, 0o755);

            const previousPath = process.env.PATH;
            process.env.PATH = `${wrapperRoot}:${previousPath ?? ''}`;
            try {
                const port = shellPort(
                    'jcosta33/sourdaw',
                    {
                        capture: () => expect.fail('receipt authority reads should not query GitHub'),
                        run: () => expect.fail('receipt authority reads should not run shell commands'),
                    },
                    { primaryRoot: root }
                );

                expect(() => port.clearDeliveryReceiptAuthority(2495)).toThrow(
                    /could not be cleared|could not be verified|cannot be verified/i
                );
            } finally {
                process.env.PATH = previousPath;
            }

            expect(readDeliveryReceiptAuthorityOid(root, 2495)).toBe(replacementOid);
        } finally {
            removeTemporaryDirectory(root);
            removeTemporaryDirectory(wrapperRoot);
        }
    }, 30_000);

    it('routes merge and receipt writes through author-role runners', () => {
        const calls: Array<{ actor: string; args: string[] }> = [];
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    calls.push({ actor: 'author', args });
                    if (args.join(' ') === 'api repos/jcosta33/sourdaw') {
                        return JSON.stringify({
                            allow_merge_commit: false,
                            allow_rebase_merge: false,
                            allow_squash_merge: true,
                            delete_branch_on_merge: false,
                        });
                    }
                    expect(args).toEqual([
                        'api',
                        '--method',
                        'POST',
                        'repos/jcosta33/sourdaw/issues/2495/comments',
                        '-f',
                        'body=receipt',
                    ]);
                    return JSON.stringify({
                        id: 1,
                        node_id: 'IC_receipt',
                        body: 'receipt',
                        user: { node_id: AUTHOR_BOT_NODE_ID, type: 'Bot' },
                        created_at: '2026-01-01T00:00:00Z',
                        updated_at: '2026-01-01T00:00:00Z',
                    });
                },
                run: () => expect.fail('unexpected run'),
            },
            {
                mergeCapture: (_command, args) => {
                    calls.push({ actor: 'author-merge', args });
                    expect(args).toEqual([
                        'api',
                        '--method',
                        'PUT',
                        'repos/jcosta33/sourdaw/pulls/2495/merge',
                        '-f',
                        'sha=head',
                        '-f',
                        'merge_method=squash',
                    ]);
                    return JSON.stringify({ merged: true, message: 'merged' });
                },
            }
        );
        expect(port.addDeliveryReceipt(2495, 'receipt').authorNodeId).toBe(AUTHOR_BOT_NODE_ID);
        port.merge(2495, 'head', false);
        expect(calls.map((call) => call.actor)).toEqual(['author', 'author', 'author-merge']);
    });

    it('wires PR operations and the regular-issue adapter to distinct least-privilege sessions', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-lock-'));
        initializeDeliveryLockRepository(root);
        const baseSha = commitBase(root);
        const disposed: string[] = [];
        const authentication = (token: string, permissions: Record<string, string>): DeliveryAuthentication => ({
            minted: { token, login: 'renamed-author[bot]', actorNodeId: AUTHOR_BOT_NODE_ID, permissions },
            session: {
                configDir: `/${token}`,
                env: { GH_TOKEN: token },
                dispose: () => disposed.push(token),
            },
        });
        const author = authentication('ghs_author', { contents: 'write', pull_requests: 'write' });
        const tracker = authentication('ghs_tracker', { issues: 'write' });
        const deliveryPort: DeliveryPort = {
            fetch: () => undefined,
            lintLedgerCrossing: () => ({ main: 'main', mergeBase: 'merge-base', paths: [] }),
            lintLedgerCrossingSince: () => expect.fail('an empty crossing reads no measurement'),
            ledgerMeasurementRuns: () => expect.fail('an empty crossing reads no measurement'),
            ledgerMeasurementPairRuns: () => expect.fail('an empty crossing reads no measurement'),
            liveLedgerMeasurementRuns: () => expect.fail('an empty crossing reads no measurement'),
            ledgerMeasurementJobs: () => expect.fail('an empty crossing reads no measurement'),
            pullRequest: (number) => {
                expect(number).toBe(2495);
                return pullRequestSnapshot({ baseRefOid: baseSha, headRefOid: baseSha });
            },
            gateProvenance: () => expect.fail('delivery domain should be injected in this coordinator test'),
            gateRequiredCheckNames: () => expect.fail('delivery domain should be injected in this coordinator test'),
            gateRequiredSkipAliases: () => expect.fail('delivery domain should be injected in this coordinator test'),
            headCheckRuns: () => expect.fail('delivery domain should be injected in this coordinator test'),
            requiredStatusCheckContexts: () =>
                expect.fail('delivery domain should be injected in this coordinator test'),
            reviewState: () => expect.fail('delivery domain should be injected in this coordinator test'),
            reviewBundleDeliveryAuthorization: () =>
                expect.fail('delivery domain should be injected in this coordinator test'),
            dependents: () => [],
            repositoryDeletesMergedBranches: () => false,
            mergeCommitMessage: () => expect.fail('the merged recovery path should not run'),
            merge: () => expect.fail('delivery domain should be injected in this coordinator test'),
            retarget: () => expect.fail('delivery domain should be injected in this coordinator test'),
            deliveryReceipts: () => [],
            deliveryReceiptProof: () => deliveryReceiptProof([]),
            addDeliveryReceipt: () => expect.fail('delivery domain should be injected in this coordinator test'),
            readDeliveryReceiptAuthority: () => undefined,
            writeDeliveryReceiptAuthority: () =>
                expect.fail('delivery domain should be injected in this coordinator test'),
            clearDeliveryReceiptAuthority: () =>
                expect.fail('delivery domain should be injected in this coordinator test'),
            log: () => undefined,
        };
        const seen: string[] = [];
        const adapterRequests: Array<{ args: string[]; token: string }> = [];
        let trackerPort: ReconcileTrackerIssuePort | undefined;
        const dependencies: DeliveryCoordinatorDependencies = {
            primaryRoot: () => root,
            serializeDelivery: async (_primaryRoot, number, operation) => {
                seen.push(`lock:${number}:acquire`);
                try {
                    return await operation({
                        ownerOid: 'f'.repeat(40),
                        markRemoteMutationAttempt: () => undefined,
                        registerSuccessfulCompletion: () => undefined,
                    });
                } finally {
                    seen.push(`lock:${number}:release`);
                }
            },
            authenticateAuthor: async () => author,
            authenticateTracker: async () => tracker,
            repositoryName: (session) => {
                seen.push(`repository:${session.env.GH_TOKEN ?? ''}`);
                return 'jcosta33/sourdaw';
            },
            deliveryPort: (_repository, auth, _root, _markAttempt) => {
                seen.push(`delivery:${auth.session.env.GH_TOKEN ?? ''}`);
                return deliveryPort;
            },
            trackerPort: (session) => {
                seen.push(`tracker:${session.env.GH_TOKEN ?? ''}`);
                trackerPort = githubTrackerIssuePort(
                    (args) => {
                        adapterRequests.push({ args, token: session.env.GH_TOKEN ?? '' });
                        if (args.includes('--paginate')) {
                            return JSON.stringify([[]]);
                        }
                        return JSON.stringify({
                            node_id: 'I_2406',
                            number: 2406,
                            repository_url: 'https://api.github.com/repos/jcosta33/sourdaw',
                            state: 'closed',
                            state_reason: 'completed',
                            body: 'unchanged tracker body',
                        });
                    },
                    (operation) => operation()
                );
                return trackerPort;
            },
            completeIssue: (issue, login, port) => {
                expect(port).not.toBe(trackerPort);
                port.update(issue, { state: 'CLOSED', stateReason: 'COMPLETED' });
                seen.push(`complete:${login}`);
            },
            deliver: (_number, port, completion) => {
                expect(port).toBe(deliveryPort);
                completion.complete(2406);
            },
        };

        try {
            await coordinateDelivery(2495, dependencies);
        } finally {
            removeTemporaryDirectory(root);
        }

        expect(author.minted.permissions).toEqual({ contents: 'write', pull_requests: 'write' });
        expect(tracker.minted.permissions).toEqual({ issues: 'write' });
        expect(seen).toEqual([
            'lock:2495:acquire',
            'repository:ghs_author',
            'delivery:ghs_author',
            'tracker:ghs_tracker',
            'delivery:ghs_author',
            `complete:${AUTHOR_BOT_NODE_ID}`,
            'lock:2495:release',
        ]);
        expect(adapterRequests).toEqual([
            {
                args: [
                    'api',
                    '--method',
                    'PATCH',
                    'repos/jcosta33/sourdaw/issues/2406',
                    '-f',
                    'state=closed',
                    '-f',
                    'state_reason=completed',
                ],
                token: 'ghs_tracker',
            },
            {
                args: ['api', '--paginate', '--slurp', 'repos/jcosta33/sourdaw/issues/2406/comments?per_page=100'],
                token: 'ghs_tracker',
            },
        ]);
        expect(disposed).toEqual(['ghs_tracker', 'ghs_author']);
    }, 30_000);
});

describe('origin/main snapshot freshness (#4436)', () => {
    const scratchRoots: string[] = [];
    // Removing the git-backed scratch repositories is fixture work (#5229).
    afterEach(() => {
        for (const root of scratchRoots.splice(0)) {
            rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    }, 30_000);

    function runGitWithInput(repository: string, args: string[], input: string): string {
        const env = { ...process.env };
        delete env.GIT_DIR;
        delete env.GIT_WORK_TREE;
        return execFileSync('git', args, { cwd: repository, env, encoding: 'utf8', input }).trim();
    }

    function commitIdentity(repository: string): void {
        runGit(repository, ['config', 'user.email', 'agent@example.invalid']);
        runGit(repository, ['config', 'user.name', 'agent']);
    }

    /** Advances the bare origin's main by one commit built with plumbing, leaving any clone's tracking ref behind. */
    function advanceBareMain(origin: string): string {
        const blob = runGitWithInput(origin, ['hash-object', '-w', '--stdin'], 'second\n');
        const tree = runGitWithInput(origin, ['mktree'], `100644 blob ${blob}\tfile.txt\n`);
        const parent = runGit(origin, ['rev-parse', 'refs/heads/main']);
        const commit = runGit(origin, ['commit-tree', tree, '-p', parent, '-m', 'second']);
        runGit(origin, ['update-ref', 'refs/heads/main', commit]);
        return commit;
    }

    /**
     * A bare origin advanced past what the clone's refs/remotes/origin/main names — the exact
     * post-merge state the issue reproduces: without a fetch before the resolve, the launcher
     * pins and executes the pre-merge closure while the true remote main has moved.
     */
    function staleCloneFixture(): { primary: string; oldHead: string; newHead: string } {
        const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-stale-origin-')));
        scratchRoots.push(fixtureRoot);
        const origin = join(fixtureRoot, 'origin.git');
        const primary = join(fixtureRoot, 'primary');
        runGit(fixtureRoot, ['init', '--quiet', '--bare', '--initial-branch', 'main', origin]);
        commitIdentity(origin);
        runGit(fixtureRoot, ['clone', '--quiet', origin, primary]);
        commitIdentity(primary);
        writeFileSync(join(primary, 'file.txt'), 'first\n');
        runGit(primary, ['add', 'file.txt']);
        runGit(primary, ['commit', '--quiet', '-m', 'first']);
        runGit(primary, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);
        runGit(primary, ['fetch', '--quiet', 'origin']);
        const oldHead = runGit(primary, ['rev-parse', 'refs/remotes/origin/main']);
        const newHead = advanceBareMain(origin);
        return { primary, oldHead, newHead };
    }

    /**
     * Runs real git, but sends the launcher's GitHub URL to a local bare origin: the pin is what the
     * remote reports, and these cases need a remote they control without reaching github.com.
     */
    function redirectedSpawn(origin: string): OriginFetchSpawn {
        return (command, args, options) => {
            const result = spawnSync(
                command,
                args.map((arg) => (arg === GITHUB_ORIGIN_URL ? pathToFileURL(origin).href : arg)),
                { ...options, encoding: 'utf8' }
            );
            return { status: result.status, stdout: result.stdout, stderr: result.stderr };
        };
    }

    it('pins the commit the remote reports, so a remote merge is visible without an external fetch', () => {
        const { primary, oldHead, newHead } = staleCloneFixture();
        expect(oldHead).not.toBe(newHead);

        const pinned = fetchOriginMain(
            { gitPath: 'git', primaryRoot: primary, commonDir: join(primary, '.git') },
            redirectedSpawn(join(dirname(primary), 'origin.git'))
        );

        expect(pinned).toEqual({ commit: newHead });
        expect(runGit(primary, ['rev-parse', 'refs/remotes/origin/main'])).toBe(newHead);
    }, 30_000);

    it('refuses when the remote cannot be reached instead of resolving the local ref', () => {
        const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-dead-origin-')));
        scratchRoots.push(fixtureRoot);
        const primary = join(fixtureRoot, 'primary');
        runGit(fixtureRoot, ['init', '--quiet', primary]);
        commitIdentity(primary);
        writeFileSync(join(primary, 'file.txt'), 'content\n');
        runGit(primary, ['add', 'file.txt']);
        runGit(primary, ['commit', '--quiet', '-m', 'first']);
        const head = runGit(primary, ['rev-parse', 'HEAD']);
        // A remote that cannot be reached, and a tracking ref a fallback would have resolved.
        runGit(primary, ['update-ref', 'refs/remotes/origin/main', head]);

        expect(() =>
            fetchOriginMain(
                { gitPath: 'git', primaryRoot: primary, commonDir: join(primary, '.git') },
                redirectedSpawn(join(fixtureRoot, 'missing.git'))
            )
        ).toThrow(
            /cannot pin origin\/main from GitHub: git ls-remote failed: [\s\S]*; refusing to run a trusted write/
        );
        expect(runGit(primary, ['rev-parse', 'refs/remotes/origin/main'])).toBe(head);
    }, 30_000);

    it('fetchOriginMain runs under the scrubbed read environment and refuses every failure shape', () => {
        const calls: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
        const pinned = 'f'.repeat(40);
        const input = { gitPath: '/usr/bin/git', primaryRoot: '/repo', commonDir: '/repo/.git' };
        const spawn: OriginFetchSpawn = (command, args, options) => {
            calls.push({ command, args, cwd: options.cwd, env: options.env });
            if (args[0] === 'rev-parse') {
                return { status: 1, stdout: '', stderr: '' };
            }
            return { status: 0, stdout: args.includes('ls-remote') ? `${pinned}\trefs/heads/main\n` : '', stderr: '' };
        };
        expect(fetchOriginMain(input, spawn)).toEqual({ commit: pinned });
        expect(calls.every(({ command }) => command === '/usr/bin/git')).toBe(true);
        // The ambient environment would carry a lane-reachable credential helper, proxy or askpass;
        // the pin runs under the same scrubbed environment every launcher Git read uses, and the
        // network calls add only the launcher's own repository and the primary's object store.
        for (const { cwd, env } of calls) {
            if (cwd === '/repo') {
                expect(env).toEqual(trustedGitReadEnv());
            } else {
                expect(env).toEqual({
                    ...trustedGitReadEnv(),
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_DIR: cwd,
                    GIT_OBJECT_DIRECTORY: '/repo/.git/objects',
                });
            }
        }

        const failingLsRemote =
            (reply: { status: number | null; stderr: string | undefined }): OriginFetchSpawn =>
            (command, args, options) =>
                args.includes('ls-remote') ? { ...reply, stdout: '' } : spawn(command, args, options);
        expect(() => fetchOriginMain(input, failingLsRemote({ status: 128, stderr: 'fatal: remote error\n' }))).toThrow(
            'cannot pin origin/main from GitHub: git ls-remote failed: fatal: remote error;'
        );
        expect(() => fetchOriginMain(input, failingLsRemote({ status: null, stderr: '' }))).toThrow(
            'git ls-remote failed without diagnostics (exit signal)'
        );
        // A spawn-level failure (EMFILE, ENOENT) answers status null with stderr undefined; the
        // refusal must survive it rather than crash on .trim of undefined.
        expect(() => fetchOriginMain(input, failingLsRemote({ status: null, stderr: undefined }))).toThrow(
            'git ls-remote failed without diagnostics (exit signal)'
        );
    });
});
