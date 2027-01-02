import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from 'yaml';

import { CleanupRefusal, prepareDeliveredLane, removeDeliveredLane } from '../deliveredLaneCleanup.ts';
import {
    DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS,
    dispatchLedgerMeasurementOnPairBranch,
    LedgerMeasurementDispatchRequired,
    sweepDeliveredLedgerMeasurementRefs,
    type LedgerMeasurementJobs,
    type LedgerMeasurementRef,
    type LedgerMeasurementRefPort,
    type LedgerMeasurementRun,
} from '../deliverLedgerMeasurement.ts';
import { ledgerMeasurementRefShellPort } from '../deliverLedgerMeasurementShell.ts';
import {
    coordinateDelivery,
    DeliveryMergeRejectedError,
    deliverPullRequest as deliverPullRequestWithTracker,
    deliverPullRequestWithRequiredCi as deliverPullRequestWithRequiredCiAndTracker,
    expectedAbsentDeliveryReceiptAuthority,
    gateRequiredCheckNames,
    gateRequiredSkipAliases,
    parseCliArgs,
    readGateRequiredCheckNames,
    RISK_PLAN_POLICY_CUTOVER,
    runDeliverCli,
    shellPort,
    withPullRequestDeliveryLock,
    type DeliveryAuthentication,
    type DeliveryCoordinatorDependencies,
    type DeliveryReceiptAuthorityExpectation,
    type DeliveryReceiptProof,
    type DeliveryPort,
    type HeadCheckRun,
    type PersistedDeliveryReceiptAuthority,
    type PullRequestSnapshot,
    type ReviewState,
    type ShellRunner,
    type StackedPullRequest,
    type TrackerCompletionPort,
    type DeliveryAuthorizationBinding,
    type GateProvenanceFacts,
    run,
} from '../deliverPullRequest';
import { refreshCommitGraph } from '../deliveryGit.ts';
import {
    MANUAL_TEST_REPORT_PROMPT,
    composeDeliveryReceipt,
    parseDeliveryReceipt,
    type ManualTestReport,
} from '../deliveryReceipt.ts';
import { classifiedDeliveryPort, retryDeliveryClassification } from '../deliveryRemoteInspection.ts';
import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_LOCK_REASON,
    AUTHOR_MINT_PERMISSIONS,
    DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    ORCHESTRATOR_USER_NODE_ID,
    GITHUB_HTTPS_REMOTE,
    REQUIRED_BASE_BRANCH,
    REVIEWER_BOT_NODE_ID,
    authenticateRole,
    githubAuthorizationGitEnv,
    type GitHubJsonClient,
    type MintPermissions,
} from '../githubAppIdentity.ts';
import { parseWorktrees } from '../lane-removal/targets.ts';
import { reviewBundlePath } from '../reviewBundleLocator.ts';
import { summarizeGateWorkflow } from '../trusted-github/gate-workflow.ts';

import type { CrossingSinceMeasuredMain, LintLedgerCrossing } from '../lintLedgerCrossing.ts';

const MEASURED_MAIN = 'a'.repeat(40);
const GITHUB_ACTIONS_APP = 'MDM6QXBwMTUzNjg=';

const WORKFLOW_PATH = '.github/workflows/health-gates.yml';

// Cases that spawn git or node, or create and remove real fixture directories, pass an explicit 30 s ceiling
// because they measured up to ~6 s on a loaded machine (#5229). In-memory cases keep vitest's 5 s default so an
// injected delay in them still fails.

// Fixture repositories must not inherit the host's global git config. A global trace2 consumer (git-ai) keeps writing
// refs/notes/ai and working logs into a fixture's .git after `git commit` returns, which raced fixture teardown into
// ENOTEMPTY and moved refs/notes/ai under assertions (#5933). Assigned directly because per-test
// `vi.unstubAllEnvs()` would drop a stub.
const HERMETIC_GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } as const;
const hostGitEnv = new Map<string, string | undefined>();

beforeAll(() => {
    for (const [name, value] of Object.entries(HERMETIC_GIT_ENV)) {
        hostGitEnv.set(name, process.env[name]);
        process.env[name] = value;
    }
});

afterAll(() => {
    for (const [name, value] of hostGitEnv) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
});

/**
 * A throwaway mint key composed at runtime, so no credential-shaped literal is committed: the
 * real `authenticateRole` under test signs its app JWT with it before the stubbed request client
 * records the mint body.
 */
const { privateKey: mintKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const mintPem = mintKey.export({ type: 'pkcs1', format: 'pem' }).toString();

/**
 * The launcher's own parse, serialized exactly as it reaches the snapshot. Going through it rather
 * than a fixture keeps these cases honest about the whole path a delivery actually takes. Called
 * workflows come from the same reader the launcher uses, fed here from `calledSources` — the live
 * tests pass the real files, and a snippet that calls a workflow nobody carried reads back as
 * unreadable, exactly as a missing file at the pinned commit would.
 */
async function gateWorkflowSummary(
    workflowSource: string,
    calledSources: Record<string, string> = {}
): Promise<string> {
    return JSON.stringify(
        await summarizeGateWorkflow(workflowSource, parse, (usesPath) => {
            const source = calledSources[usesPath];
            if (source === undefined) {
                throw new Error(`no called-workflow fixture for ${usesPath}`);
            }
            return source;
        })
    );
}

async function gatingNamesFor(
    workflowSource: string,
    calledSources: Record<string, string> = {}
): Promise<ReadonlySet<string>> {
    return gateRequiredCheckNames(await gateWorkflowSummary(workflowSource, calledSources));
}

/** The raw template names a scope-skipped matrix run reports under, for every resolved gating name. */
async function gatingSkipAliasesFor(
    workflowSource: string,
    calledSources: Record<string, string> = {}
): Promise<ReadonlyMap<string, string>> {
    return gateRequiredSkipAliases(await gateWorkflowSummary(workflowSource, calledSources));
}

async function refusalFor(workflowSource: string, calledSources: Record<string, string> = {}): Promise<string> {
    try {
        await gatingNamesFor(workflowSource, calledSources);
    } catch (error) {
        return String(error);
    }
    return 'no refusal';
}

/**
 * The read's own refusal, as the port would raise it: cases that pin a delivery refusing because the
 * workflow read refuses pass this error through `gateRequiredCheckNames` rather than restating the
 * message, so the two layers cannot drift apart.
 */
async function refusalErrorFor(workflowSource: string, calledSources: Record<string, string> = {}): Promise<Error> {
    try {
        await gatingNamesFor(workflowSource, calledSources);
    } catch (error) {
        if (error instanceof Error) {
            return error;
        }
        throw error;
    }
    throw new Error('no refusal');
}

/**
 * What the `yaml` package says the check name is, derived here independently of the gate: a job's
 * declared `name`, or its job id when it declares none. Every shape below is asserted against this
 * rather than against a hand-copied expectation, so a divergence from the parser fails the test.
 */
function parserCheckName(workflowSource: string, jobId: string): string {
    const workflow = parse(workflowSource) as { jobs?: Record<string, { name?: unknown } | null> };
    const declared = workflow.jobs?.[jobId]?.name;
    return typeof declared === 'string' && declared !== '' ? declared : jobId;
}

/** The job ids the gate declares, read with the `yaml` package rather than derived by the gate. */
function parserGateNeeds(workflowSource: string): string[] {
    const workflow = parse(workflowSource) as { jobs?: Record<string, { needs?: unknown } | null> };
    const needs = workflow.jobs?.gate?.needs;
    // The gate accepts a single job id or a list of them; the parser reads both the same way.
    if (typeof needs === 'string' && needs !== '') {
        return [needs];
    }
    if (!Array.isArray(needs)) {
        throw new TypeError(`${WORKFLOW_PATH} declares no gate needs list`);
    }
    return needs as string[];
}

/**
 * The full gating set the `yaml` package derives from the same files, independently of the gate:
 * a direct job contributes its own check name, and a job calling a reusable workflow contributes
 * one `<caller name> / <inner name>` per inner job, with `matrix.<dimension>` references in an
 * inner name substituted from the matrix values the called file declares — the same reading GitHub
 * applies when it reports `Validation / Unit suite 1/4` beside `Validation / Unit suite 2/4`.
 */
function parserGatingCheckNames(workflowSource: string, calledSources: Record<string, string>): string[] {
    const workflow = parse(workflowSource) as {
        jobs?: Record<string, { uses?: unknown; strategy?: unknown } | null>;
    };
    const names: string[] = [];
    for (const jobId of parserGateNeeds(workflowSource)) {
        const job = workflow.jobs?.[jobId];
        if (job === undefined || job === null) {
            throw new TypeError(`${WORKFLOW_PATH} defines no ${jobId} job`);
        }
        if (typeof job.uses !== 'string') {
            names.push(parserCheckName(workflowSource, jobId));
            continue;
        }
        const calledSource = calledSources[job.uses];
        if (calledSource === undefined) {
            throw new TypeError(`no called-workflow fixture for ${job.uses}`);
        }
        const called = parse(calledSource) as {
            jobs?: Record<string, { name?: unknown; strategy?: unknown } | null>;
        };
        const callerName = parserCheckName(workflowSource, jobId);
        for (const [innerId, inner] of Object.entries(called.jobs ?? {})) {
            const declared = inner?.name;
            const template = typeof declared === 'string' && declared !== '' ? declared : innerId;
            names.push(
                ...parserMatrixNames(template, inner?.strategy).map((innerName) => `${callerName} / ${innerName}`)
            );
        }
    }
    return [...new Set(names)];
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }

    return value as Record<string, unknown>;
}

/**
 * The matrix reading, re-derived here from the parsed strategy rather than
 * from the gate's code. It keeps the gate's literal-substitution semantics —
 * the replacement is a function, so a `$` pattern in a matrix value cannot
 * collapse — while sharing none of the gate's implementation.
 */
function parserMatrixNames(template: string, strategy: unknown): string[] {
    if (!template.includes('${{')) {
        return [template];
    }
    const matrix =
        strategy !== null && typeof strategy === 'object' && !Array.isArray(strategy)
            ? (strategy as Record<string, unknown>).matrix
            : undefined;
    if (matrix === null || typeof matrix !== 'object' || Array.isArray(matrix)) {
        throw new TypeError(`no matrix declared for ${template}`);
    }
    let resolved = [template];
    for (const [dimension, values] of Object.entries(matrix as Record<string, unknown>)) {
        if (!Array.isArray(values)) {
            throw new TypeError(`matrix.${dimension} for ${template} is not a static list`);
        }
        const reference = new RegExp(`\\$\\{\\{\\s*matrix\\.${dimension}\\s*\\}\\}`, 'g');
        resolved = resolved.flatMap((name) => values.map((value) => name.replaceAll(reference, () => String(value))));
    }
    return resolved;
}

function parserSkipAliases(workflowSource: string, calledSources: Record<string, string>): Map<string, string> {
    const workflow = parse(workflowSource) as {
        jobs?: Record<string, { uses?: unknown } | null>;
    };
    const aliases = new Map<string, string>();
    for (const jobId of parserGateNeeds(workflowSource)) {
        const job = workflow.jobs?.[jobId];
        if (job === undefined || job === null || typeof job.uses !== 'string') {
            continue;
        }
        const calledSource = calledSources[job.uses];
        if (calledSource === undefined) {
            throw new TypeError(`no called-workflow fixture for ${job.uses}`);
        }
        const called = parse(calledSource) as {
            jobs?: Record<string, { name?: unknown; strategy?: unknown } | null>;
        };
        const callerName = parserCheckName(workflowSource, jobId);
        for (const inner of Object.values(called.jobs ?? {})) {
            const declared = inner?.name;
            const template = typeof declared === 'string' && declared !== '' ? declared : undefined;
            if (template === undefined || !template.includes('${{')) {
                continue;
            }
            for (const resolved of parserMatrixNames(template, inner?.strategy)) {
                aliases.set(`${callerName} / ${resolved}`, `${callerName} / ${template}`);
            }
        }
    }
    return aliases;
}

function relationshipBody(relationship: string): string {
    return `### 🎯 What does this PR do?
Change.
### 🧪 How to test
Run.
### 🖼️ Screenshots
None.
### 📌 Related issues & additional notes
${relationship}`;
}

function persistedPostMergeValidation(
    headRefOid: string,
    pullRequestBody: string,
    trackerTarget: number,
    options: { headRefName?: string; baseRefName?: string; title?: string } = {}
) {
    return {
        headRefOid,
        headRefName: options.headRefName ?? 'feat/gate',
        baseRefName: options.baseRefName ?? 'main',
        title: options.title ?? 'feat(delivery): add gate',
        bodySha256: createHash('sha256').update(pullRequestBody).digest('hex'),
        trackerTarget,
    };
}

const body = relationshipBody('None.');
const MERGE_COMMIT_OID = 'f'.repeat(40);

/** The squash message GitHub writes when deliver pins `commit_title` and `commit_message`. */
function squashMessage(pullRequestBody: string, title = 'feat(delivery): add gate'): string {
    return `${title} (#42)\n\n${pullRequestBody}`;
}
const ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT =
    'comments(first:100,after:$cursor,orderBy:{field:UPDATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id lastEditedAt}}';
const ORDERED_RECEIPT_PROOF_QUERY = `query=query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){${ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT}}}}`;

type MergeSettings = {
    allow_merge_commit: boolean;
    allow_rebase_merge: boolean;
    allow_squash_merge: boolean;
    delete_branch_on_merge: boolean;
};

function liveTargetResponse(head = 'a'.repeat(40), main = MEASURED_MAIN) {
    return JSON.stringify({
        data: {
            repository: {
                pullRequest: {
                    state: 'OPEN',
                    isDraft: false,
                    headRefOid: head,
                    baseRefName: 'main',
                    baseRef: { name: 'main', target: { oid: main } },
                },
            },
        },
    });
}

function mergePolicyPort(settings: string | Error, markRemoteMutationAttempt: () => void = () => undefined) {
    const captures: Array<{ command: string; args: string[] }> = [];
    const port = shellPort(
        'jcosta33/sourdaw',
        {
            capture: (command, args) => {
                if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                    return liveTargetResponse();
                }
                captures.push({ command, args });
                if (args.join(' ') === 'api repos/jcosta33/sourdaw') {
                    if (settings instanceof Error) {
                        throw settings;
                    }
                    return settings;
                }
                if (args.includes('repos/jcosta33/sourdaw/pulls/42/merge')) {
                    return JSON.stringify({ merged: true, message: 'merged' });
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        },
        {
            markRemoteMutationAttempt,
            mergeCapture: (command, args) => {
                captures.push({ command, args });
                return JSON.stringify({ merged: true, message: 'merged' });
            },
        }
    );
    return { captures, port };
}

function mergeSettings(settings: MergeSettings): string {
    return JSON.stringify(settings);
}

function annotatedBlobTagOid(primaryRoot: string, targetOid: string, name: string): string {
    return execFileSync('git', ['mktag'], {
        cwd: primaryRoot,
        encoding: 'utf8',
        input: `object ${targetOid}
type blob
tag ${name}
tagger Test User <test@example.com> 1704067200 +0000

delivery receipt authority tag
`,
    }).trim();
}

type ReviewPageFixture = {
    nodes: unknown[];
    hasPreviousPage: boolean;
    startCursor?: string | null;
};

type ReviewThreadPageFixture = {
    nodes: unknown[];
    hasNextPage: boolean;
    endCursor?: string | null;
};

type ReviewStateIdentityFixture = {
    pullRequestId?: string;
    headRefOid?: string;
};

function reviewStateResponse(
    reviews: ReviewPageFixture,
    reviewThreads: ReviewThreadPageFixture,
    identity: ReviewStateIdentityFixture = {},
    errors?: unknown[]
): string {
    return JSON.stringify({
        ...(errors === undefined ? {} : { errors }),
        data: {
            repository: {
                pullRequest: {
                    id: identity.pullRequestId ?? 'pull-request-id',
                    headRefOid: identity.headRefOid ?? 'head',
                    reviews: {
                        nodes: reviews.nodes,
                        pageInfo: {
                            hasPreviousPage: reviews.hasPreviousPage,
                            ...(reviews.startCursor === undefined ? {} : { startCursor: reviews.startCursor }),
                        },
                    },
                    reviewThreads: {
                        nodes: reviewThreads.nodes,
                        pageInfo: {
                            hasNextPage: reviewThreads.hasNextPage,
                            ...(reviewThreads.endCursor === undefined ? {} : { endCursor: reviewThreads.endCursor }),
                        },
                    },
                },
            },
        },
    });
}

function acceptanceReview() {
    return {
        id: 'orchestrator-acceptance',
        databaseId: 1,
        state: 'APPROVED',
        submittedAt: '2026-09-09T00:00:00Z',
        author: { id: ORCHESTRATOR_USER_NODE_ID, login: 'jcosta33', __typename: 'User' },
        commit: { oid: 'head' },
    };
}

function writeLegacyReviewBundleManifest(primaryRoot: string, number: number, head: string): void {
    const bundle = reviewBundlePath(primaryRoot, number, head);
    mkdirSync(bundle, { recursive: true });
    writeFileSync(
        join(bundle, 'manifest.json'),
        JSON.stringify({
            pr: number,
            baseRefName: 'main',
            baseSha: 'base',
            headSha: head,
            generated: ['manifest.json', 'review-size.json'],
        })
    );
}

/** Answers the shell port's lint-ledger crossing reads as a tree with no ledger and no shared change. */
function lintLedgerGitRead(command: string, args: string[]): string | undefined {
    if (command !== 'git') {
        return undefined;
    }
    const [subcommand, ...rest] = args;
    if (subcommand === 'rev-parse' && rest[0] === '--verify') {
        return rest.at(-1)?.replace(/\^\{commit\}$/u, '');
    }
    if (subcommand === 'merge-base') {
        return 'merge-base';
    }
    if (subcommand === 'ls-tree' || subcommand === 'cat-file' || (subcommand === 'diff' && rest.includes('-z'))) {
        return '';
    }
    return undefined;
}

function stackedDeliveryPort(finalSettings: MergeSettings, primaryRoot: string) {
    const captures: Array<{ command: string; args: string[] }> = [];
    const mergeCaptures: Array<{ command: string; args: string[] }> = [];
    let child = pullRequest({ ...stacked(), baseRefOid: 'base' });
    let deliveryReceipt: DeliveryReceiptComment | undefined;
    let primaryMerged = false;
    const shell: ShellRunner = {
        capture: (command, args) => {
            captures.push({ command, args });
            if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                return liveTargetResponse();
            }
            const joined = args.join(' ');
            if (command === 'git' && joined === 'rev-parse HEAD') {
                return 'a'.repeat(40);
            }
            if (command === 'git' && joined === 'status --porcelain=v1') {
                return '';
            }
            if (command === 'git' && joined === 'rev-parse refs/remotes/origin/main') {
                return 'base';
            }
            if (command === 'git' && args[0] === 'merge-base' && args[1] !== '--is-ancestor') {
                return args[1] ?? 'base';
            }
            const lintLedgerRead = lintLedgerGitRead(command, args);
            if (lintLedgerRead !== undefined) {
                return lintLedgerRead;
            }
            if (joined.includes('pr view')) {
                if (args.includes('43')) {
                    return JSON.stringify(shellPullRequest(child));
                }
                if (primaryMerged) {
                    return JSON.stringify(
                        shellPullRequest(pullRequest({ headRefOid: 'a'.repeat(40), state: 'MERGED' }))
                    );
                }
                return JSON.stringify(shellPullRequest(pullRequest({ headRefOid: 'a'.repeat(40) })));
            }
            if (joined.includes('mergedBy{__typename')) {
                return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
            }
            if (joined.includes('comments(last:1){totalCount nodes{id}}')) {
                return JSON.stringify({
                    data: {
                        repository: {
                            pullRequest: {
                                comments: {
                                    totalCount: deliveryReceipt === undefined ? 0 : 1,
                                    nodes: deliveryReceipt === undefined ? [] : [{ id: deliveryReceipt.id }],
                                },
                            },
                        },
                    },
                });
            }
            if (joined.includes('comments(first:') && joined.includes('lastEditedAt')) {
                return JSON.stringify({
                    data: {
                        repository: {
                            pullRequest: {
                                comments: {
                                    totalCount: deliveryReceipt === undefined ? 0 : 1,
                                    pageInfo: { hasNextPage: false, endCursor: null },
                                    nodes:
                                        deliveryReceipt === undefined
                                            ? []
                                            : [{ id: deliveryReceipt.id, lastEditedAt: null }],
                                },
                            },
                        },
                    },
                });
            }
            if (joined.includes('query=')) {
                return JSON.stringify({
                    data: {
                        repository: {
                            pullRequest: {
                                id: 'pull-request-id',
                                databaseId: 1,
                                headRefOid: 'a'.repeat(40),
                                reviews: {
                                    nodes: [
                                        {
                                            id: 'review-approved',
                                            databaseId: 1,
                                            state: 'APPROVED',
                                            submittedAt: '2026-08-19T00:00:00Z',
                                            author: {
                                                id: REVIEWER_BOT_NODE_ID,
                                                login: 'renamed-reviewer[bot]',
                                                __typename: 'Bot',
                                            },
                                            commit: { oid: 'a'.repeat(40) },
                                        },
                                        { ...acceptanceReview(), commit: { oid: 'a'.repeat(40) } },
                                    ],
                                    pageInfo: { hasPreviousPage: false, startCursor: null },
                                },
                                reviewThreads: {
                                    nodes: [],
                                    pageInfo: { hasNextPage: false, endCursor: null },
                                },
                            },
                        },
                    },
                });
            }
            if (joined.includes('pulls?state=open')) {
                return JSON.stringify([
                    [
                        {
                            number: 43,
                            state: 'open',
                            head: { ref: 'feat/child', sha: 'child-head' },
                            base: { ref: 'feat/gate' },
                        },
                    ],
                ]);
            }
            if (joined.includes('.delete_branch_on_merge')) {
                return 'false';
            }
            const gateProvenance = shellGateProvenanceResponse(args, 'a'.repeat(40));
            if (gateProvenance !== undefined) {
                return gateProvenance;
            }
            if (joined.includes('issues/42/comments?per_page=100')) {
                return JSON.stringify([
                    [
                        ...(deliveryReceipt === undefined
                            ? []
                            : [
                                  {
                                      node_id: deliveryReceipt.id,
                                      body: deliveryReceipt.body,
                                      user: {
                                          node_id: deliveryReceipt.authorNodeId,
                                          login: deliveryReceipt.authorLogin,
                                          type: deliveryReceipt.authorType,
                                      },
                                      created_at: deliveryReceipt.createdAt,
                                      updated_at: deliveryReceipt.updatedAt,
                                  },
                              ]),
                    ],
                ]);
            }
            if (joined.includes('POST repos/jcosta33/sourdaw/issues/42/comments')) {
                deliveryReceipt = {
                    id: 'IC_delivery_42',
                    body: args.find((argument) => argument.startsWith('body='))?.slice('body='.length) ?? '',
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                };
                return JSON.stringify({
                    node_id: deliveryReceipt.id,
                    body: deliveryReceipt.body,
                    user: {
                        node_id: deliveryReceipt.authorNodeId,
                        login: deliveryReceipt.authorLogin,
                        type: deliveryReceipt.authorType,
                    },
                    created_at: deliveryReceipt.createdAt,
                    updated_at: deliveryReceipt.updatedAt,
                });
            }
            if (joined === 'api repos/jcosta33/sourdaw') {
                return mergeSettings(finalSettings);
            }
            if (joined.includes('/merge')) {
                primaryMerged = true;
                return JSON.stringify({ merged: true, message: 'merged' });
            }
            throw new Error(`unexpected capture: ${command} ${joined}`);
        },
        run: (_command, args) => {
            if (args.includes('PATCH')) {
                child = { ...child, baseRefName: 'main' };
            }
        },
    };
    const port = shellPort('jcosta33/sourdaw', shell, {
        primaryRoot,
        reviewPolicy: () => ({ general: false, base: 'base' }),
        mergeCapture: (command, args) => {
            mergeCaptures.push({ command, args });
            return shell.capture(command, args);
        },
    });
    return { captures, mergeCaptures, port };
}

/**
 * The fake port's default review binding is `legacy`, so the default fixture models a pull request
 * opened before the risk-plan policy; cases about the plan-carrying era set a later `createdAt`.
 */
const PRE_RISK_PLAN_CREATED_AT = '2026-09-18T12:00:00Z';
const POST_RISK_PLAN_CREATED_AT = '2026-11-11T08:00:00Z';

function pullRequest(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
    return {
        number: 42,
        createdAt: PRE_RISK_PLAN_CREATED_AT,
        state: 'OPEN',
        isDraft: false,
        title: 'feat(delivery): add gate',
        body,
        headRefName: 'feat/gate',
        headRefOid: 'head',
        baseRefName: 'main',
        baseRefOid: 'base',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: '',
        changedFiles: 3,
        additions: 40,
        deletions: 5,
        mergedByActorNodeId: overrides.state === 'MERGED' ? AUTHOR_BOT_NODE_ID : null,
        ...overrides,
    };
}

function shellPullRequest(snapshot: PullRequestSnapshot): Omit<PullRequestSnapshot, 'mergedByActorNodeId'> & {
    mergedBy: { is_bot: true; login: string } | null;
} {
    const { mergedByActorNodeId, ...fields } = snapshot;
    return {
        ...fields,
        mergedBy:
            mergedByActorNodeId === null
                ? null
                : {
                      is_bot: true,
                      login:
                          mergedByActorNodeId === AUTHOR_BOT_NODE_ID ? 'renamed-author[bot]' : 'renamed-foreign[bot]',
                  },
    };
}

function shellMergedByGraphql(
    mergedBy: { __typename: 'Bot'; id: string } | { __typename: 'User'; id?: string } | null
): string {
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

const ACTIONS_APP_NODE_ID = 'MDM6QXBwMTUzNjg=';
type GateWorkflowRunFixture = GateProvenanceFacts['workflowRuns'][number];
type GateWorkflowAttemptFixture = GateWorkflowRunFixture['attempts'][number];

function gateAttempt(
    attempt: number,
    conclusion: string,
    gateJobId: number,
    planConclusion: string = 'success'
): GateWorkflowAttemptFixture {
    return {
        attempt,
        conclusion,
        jobs: [
            { id: gateJobId - 1, name: 'Plan required checks', conclusion: planConclusion },
            { id: gateJobId, name: 'Gate', conclusion: conclusion === 'cancelled' ? 'failure' : conclusion },
        ],
    };
}

function gateWorkflowRun(
    id: number,
    head: string,
    attempts: GateWorkflowAttemptFixture[],
    overrides: Partial<GateWorkflowRunFixture> = {}
): GateWorkflowRunFixture {
    return {
        id,
        path: WORKFLOW_PATH,
        headSha: head,
        checkSuiteId: id * 10,
        runAttempt: attempts.length,
        attempts,
        ...overrides,
    };
}

/** The Gate check runs GitHub reports for these runs: one per attempt, carrying its Gate job's id. */
function gateCheckRunsFor(runs: GateWorkflowRunFixture[]): GateProvenanceFacts['gateCheckRuns'] {
    return runs.flatMap((run) =>
        run.attempts.flatMap((attempt) =>
            attempt.jobs
                .filter((job) => job.name === 'Gate')
                .map((job) => ({
                    id: job.id,
                    status: 'completed',
                    conclusion: job.conclusion,
                    appNodeId: ACTIONS_APP_NODE_ID,
                    checkSuiteId: run.checkSuiteId,
                }))
        )
    );
}

function gateProvenanceFor(runs: GateWorkflowRunFixture[]): GateProvenanceFacts {
    return { commitStatusContexts: [], gateCheckRuns: gateCheckRunsFor(runs), workflowRuns: runs };
}

/**
 * GitHub's REST answers for one clean health-gates run on `head`, for shell-port fixtures that run a
 * whole delivery. Returns undefined for any other read so the fixture keeps refusing unknown calls.
 */
function shellGateProvenanceResponse(args: string[], head = 'head'): string | undefined {
    const endpoint = args.at(-1) ?? '';
    const paginated = args.includes('--paginate') && args.includes('--slurp');
    const commit = `repos/jcosta33/sourdaw/commits/${head}`;
    const attempt = 'repos/jcosta33/sourdaw/actions/runs/100/attempts/1';
    if (paginated && endpoint === `${commit}/statuses?per_page=100`) {
        return JSON.stringify([[]]);
    }
    if (paginated && endpoint === `${commit}/check-runs?check_name=Gate&filter=all&per_page=100`) {
        return JSON.stringify([
            {
                total_count: 1,
                check_runs: [
                    {
                        id: 2002,
                        name: 'Gate',
                        status: 'completed',
                        conclusion: 'success',
                        app: { node_id: ACTIONS_APP_NODE_ID },
                        check_suite: { id: 1000 },
                    },
                ],
            },
        ]);
    }
    if (
        paginated &&
        endpoint === `repos/jcosta33/sourdaw/actions/runs?head_sha=${head}&event=pull_request&per_page=100`
    ) {
        return JSON.stringify([
            {
                total_count: 2,
                workflow_runs: [
                    { id: 100, path: WORKFLOW_PATH, head_sha: head, check_suite_id: 1000, run_attempt: 1 },
                    {
                        id: 101,
                        path: '.github/workflows/pr-checks.yml',
                        head_sha: head,
                        check_suite_id: 1010,
                        run_attempt: 1,
                    },
                ],
            },
        ]);
    }
    if (!paginated && endpoint === attempt) {
        return JSON.stringify({ id: 100, run_attempt: 1, conclusion: 'success' });
    }
    if (paginated && endpoint === `${attempt}/jobs?per_page=100`) {
        return JSON.stringify([
            {
                total_count: 2,
                jobs: [
                    { id: 2001, name: 'Plan required checks', conclusion: 'success' },
                    { id: 2002, name: 'Gate', conclusion: 'success' },
                ],
            },
        ]);
    }
    return undefined;
}

function cleanGateProvenance(head: string): GateProvenanceFacts {
    return gateProvenanceFor([gateWorkflowRun(100, head, [gateAttempt(1, 'success', 2002)])]);
}

function checkRun(overrides: Partial<HeadCheckRun> = {}): HeadCheckRun {
    return { name: 'Gate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: null, ...overrides };
}

/**
 * The two runs one commit carries once a pull request is approved while its push run is in flight:
 * the push run starts first, the approved-review run starts later and re-executes the same job names.
 */
const PUSH_RUN_START = '2026-08-29T10:00:00Z';
const REVIEW_RUN_START = '2026-08-29T10:05:00Z';
const LATER_RUN_START = '2026-08-29T10:10:00Z';

const LIVE_WORKFLOW_SOURCE = readFileSync(join(import.meta.dirname, '../..', WORKFLOW_PATH), 'utf8');
const VALIDATION_WORKFLOW_SOURCE = readFileSync(
    join(import.meta.dirname, '../../.github/workflows/validation.yml'),
    'utf8'
);

/**
 * The workflows called by Gate dependencies, read from the same relative `uses` paths the launcher
 * reads at the pinned commit. Keyed by those literal paths because that is how the summary carries them.
 */
const LIVE_CALLED_SOURCES: Record<string, string> = {
    './.github/workflows/validation.yml': VALIDATION_WORKFLOW_SOURCE,
};

function staticValidationWorkflowSource(source: string): string {
    const workflow = plainRecord(parse(source));
    const jobs = plainRecord(workflow?.jobs);
    const affectedUnit = plainRecord(jobs?.['affected-unit']);
    if (workflow === undefined || jobs === undefined || affectedUnit === undefined) {
        throw new Error('validation workflow is missing a jobs.affected-unit mapping');
    }

    const strategy = plainRecord(affectedUnit.strategy);
    const matrix = plainRecord(strategy?.matrix);
    const shard = matrix?.shard;
    if (typeof shard !== 'string' || !shard.includes('${{')) {
        throw new Error('validation workflow affected-unit job no longer uses a dynamic shard matrix');
    }

    const staticAffectedUnit = {
        ...Object.fromEntries(Object.entries(affectedUnit).filter(([key]) => key !== 'strategy')),
        name: 'Affected unit tests',
    };

    return stringify({
        ...workflow,
        jobs: {
            ...jobs,
            'affected-unit': staticAffectedUnit,
        },
    });
}

/**
 * The static fixture pins the validation lane's runtime `affected-unit` matrix to a static job so
 * every other live job is still expanded by the dormant parser.
 */
const STATIC_REQUIRED_WORKFLOW_SOURCE = [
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
].join('\n');

const STATIC_VALIDATION_WORKFLOW_SOURCE = staticValidationWorkflowSource(VALIDATION_WORKFLOW_SOURCE);
const STATIC_CALLED_SOURCES = { './.github/workflows/validation.yml': STATIC_VALIDATION_WORKFLOW_SOURCE };

/** Derived independently from the static workflow and the validation lane's declared matrix. */
const gatingCheckNames: ReadonlySet<string> = new Set(
    parserGatingCheckNames(STATIC_REQUIRED_WORKFLOW_SOURCE, STATIC_CALLED_SOURCES)
);

const gatingSkipAliases: ReadonlyMap<string, string> = parserSkipAliases(
    STATIC_REQUIRED_WORKFLOW_SOURCE,
    STATIC_CALLED_SOURCES
);

/**
 * A tolerated cancelled-check shape: every cancelled name succeeded again on the same commit,
 * beside a job the workflow skipped outright and never cancelled. The names carry the validation
 * lane's `Validation / ` prefix because that is what GitHub reports for the called workflow's jobs.
 */
function supersededRunCheckRuns(): HeadCheckRun[] {
    return [
        checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
        checkRun({ name: 'Gate', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
        checkRun({
            name: 'Validation / Rust workspace and collaboration server',
            conclusion: 'SKIPPED',
            startedAt: PUSH_RUN_START,
        }),
        checkRun({ name: 'Validation / Lint', startedAt: REVIEW_RUN_START }),
        checkRun({ startedAt: REVIEW_RUN_START }),
    ];
}

/**
 * A live head reports a check run under every gating name — every job a run executes reports,
 * whatever it concluded — while the fixtures below abbreviate the rollup to the names their case
 * decides on. This completes a fixture with a success under every gating name it does not already
 * report, the shape a real head carries; without it, the refusal owed to a required name that never
 * reported would fire before the behaviour a case pins.
 */
function withGatedCoverage(checkRuns: HeadCheckRun[]): HeadCheckRun[] {
    return [
        ...checkRuns,
        ...[...gatingCheckNames]
            .filter((name) => !checkRuns.some((run) => run.name === name))
            .map((name) => checkRun({ name })),
    ];
}

type RollupPageFixture = {
    nodes: unknown[];
    totalCount?: number;
    hasNextPage?: boolean;
    endCursor?: string | null;
};

function rollupResponse(page: RollupPageFixture): string {
    return JSON.stringify({
        data: {
            repository: {
                object: {
                    statusCheckRollup: {
                        contexts: {
                            totalCount: page.totalCount ?? page.nodes.length,
                            pageInfo: {
                                hasNextPage: page.hasNextPage ?? false,
                                endCursor: page.endCursor ?? null,
                            },
                            nodes: page.nodes,
                        },
                    },
                },
            },
        },
    });
}

function rollupNodes(checkRuns: HeadCheckRun[], prefix = 'CR'): unknown[] {
    return checkRuns.map((check, index) => ({ __typename: 'CheckRun', id: `${prefix}_${index + 1}`, ...check }));
}

function deliveryReceiptProofForIds(commentIds: string[], editedCommentIds: string[] = []): DeliveryReceiptProof {
    return {
        totalCount: commentIds.length,
        latestCommentId: commentIds.at(-1),
        commentIds,
        editedCommentIds,
    };
}

function shellDeliveryReceiptProofResponse(
    commentIds: string[],
    options?: {
        hasNextPage?: boolean;
        endCursor?: string | null;
        totalCount?: number;
        editedCommentIds?: string[];
    }
) {
    return JSON.stringify({
        data: {
            repository: {
                pullRequest: {
                    comments: {
                        totalCount: options?.totalCount ?? commentIds.length,
                        pageInfo: {
                            hasNextPage: options?.hasNextPage ?? false,
                            endCursor: options?.endCursor ?? null,
                        },
                        nodes: commentIds.map((id) => ({
                            id,
                            lastEditedAt: options?.editedCommentIds?.includes(id) ? '2026-08-21T00:00:00Z' : null,
                        })),
                    },
                },
            },
        },
    });
}

function stacked(overrides: Partial<StackedPullRequest> = {}): StackedPullRequest {
    return {
        number: 43,
        state: 'OPEN',
        headRefName: 'feat/child',
        headRefOid: 'child-head',
        baseRefName: 'feat/gate',
        ...overrides,
    };
}

type FakeInput = {
    primary?: Array<PullRequestSnapshot | Error>;
    /** Served once `primary` is exhausted, until the fake merges. */
    steadyPrimary?: PullRequestSnapshot;
    review?: ReviewState;
    reviewStates?: ReviewState[];
    dependents?: StackedPullRequest[];
    dependentSets?: StackedPullRequest[][];
    pullRequests?: Array<PullRequestSnapshot | StackedPullRequest>;
    dirty?: boolean;
    headCheckRuns?: HeadCheckRun[] | Error;
    headCheckRunReads?: Array<HeadCheckRun[] | Error>;
    gateRequiredCheckNames?: ReadonlySet<string> | Error;
    gateRequiredSkipAliases?: ReadonlyMap<string, string> | Error;
    requiredStatusCheckContexts?: string[] | Error;
    deletesMergedBranches?: boolean;
    failAddReceiptOnce?: boolean;
    failRetargetOnce?: number;
    mergedByActorNodeIdAfterMerge?: string | null;
    primaryBaseRefNameOnReceiptRead?: string;
    primaryBodyOnReceiptRead?: string;
    reviewStateOnReceiptRead?: ReviewState;
    deliveryAuthorization?: DeliveryAuthorizationBinding;
    receipts?: DeliveryReceiptComment[];
    persistedReceiptAuthority?: PersistedDeliveryReceiptAuthority;
    deliveryReceiptProof?: DeliveryReceiptProof;
    mergedPrimaryAfterMerge?: Partial<PullRequestSnapshot>;
    mergeCommitMessages?: Record<string, string>;
    gateProvenance?: GateProvenanceFacts | Error;
    gateProvenanceReads?: Array<GateProvenanceFacts | Error>;
    /** Successive crossing reads; once exhausted, every read finds none. */
    lintLedgerCrossings?: LintLedgerCrossing[];
    /**
     * Successive snapshots of every measurement run GitHub holds, advanced by each live-run read;
     * once exhausted, the last one repeats. Each listing serves its own filter of the snapshot.
     */
    ledgerMeasurementRunReads?: LedgerMeasurementRun[][];
    /** Run ids older than the recent listing's window: only the pair and live listings return them. */
    ledgerMeasurementOutsideWindow?: number[];
    /** Latest-attempt evidence by run id; a run absent here reports one successful measurement job. */
    ledgerMeasurementJobs?: Record<number, LedgerMeasurementJobs>;
    /** What main crossed since a measured main, by measured main; absent means an ancestor with nothing since. */
    crossingsSince?: Record<string, CrossingSinceMeasuredMain>;
};

type DeliveryReceiptComment = {
    id: string;
    body: string;
    authorNodeId: string | null;
    authorLogin: string | null;
    authorType: string | null;
    createdAt: string;
    updatedAt: string;
};

function deliveryReceiptBody(
    pullRequestNumber: number,
    head: string,
    pullRequestBody: string,
    closingIssue: number | undefined
): string {
    const digest = createHash('sha256').update(pullRequestBody).digest('hex');
    return [
        '<!-- sourdaw-delivery-receipt:v1',
        `pull-request: ${pullRequestNumber}`,
        `head: ${head}`,
        `body-sha256: ${digest}`,
        `closing-issue: ${closingIssue === undefined ? 'none' : String(closingIssue)}`,
        '-->',
    ].join('\n');
}

function manualReportFixture(head: string): ManualTestReport {
    return {
        head,
        tested: [
            { action: 'Replay a saved clip', observed: 'The clip played once at the loop seam', outcome: 'passed' },
        ],
        untested: [
            { behavior: 'Record physical input', reason: 'Did not test because this machine has no input device' },
        ],
    };
}

const fixtureHeadForPort = new WeakMap<DeliveryPort, () => string>();

function visibleDeliveryReceiptBody(
    pullRequestNumber: number,
    head: string,
    pullRequestBody: string,
    closingIssue: number | undefined,
    observedCiState:
        | 'successful'
        | 'failed'
        | 'pending'
        | 'absent'
        | 'skipped'
        | 'cancelled'
        | 'unstable'
        | 'malformed'
        | 'unavailable'
): string {
    return composeDeliveryReceipt({
        pullRequest: pullRequestNumber,
        head,
        bodySha256: createHash('sha256').update(pullRequestBody).digest('hex'),
        closingIssue,
        ciAdmissionMode: 'advisory',
        observedCiState,
        manualTestReport: manualReportFixture(head),
    });
}

function requiredDeliveryReceiptBody(
    pullRequestNumber: number,
    head: string,
    pullRequestBody: string,
    closingIssue: number | undefined
): string {
    return composeDeliveryReceipt({
        pullRequest: pullRequestNumber,
        head,
        bodySha256: createHash('sha256').update(pullRequestBody).digest('hex'),
        closingIssue,
        ciAdmissionMode: 'required',
        manualTestReport: manualReportFixture(head),
    });
}

function authorityTrace(authority: PersistedDeliveryReceiptAuthority | undefined): string {
    if (authority === undefined) {
        return 'none';
    }
    return `${authority.phase}:${authority.receiptId}`;
}

function sameReceiptAuthority(
    left: PersistedDeliveryReceiptAuthority | undefined,
    right: PersistedDeliveryReceiptAuthority | undefined
): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function sameReceiptAuthorityExpectation(
    current: PersistedDeliveryReceiptAuthority | undefined,
    expected: DeliveryReceiptAuthorityExpectation
): boolean {
    if (expected.mode === 'absent') {
        return current === undefined;
    }
    return sameReceiptAuthority(current, expected.authority);
}

function initialPrimarySnapshots(input: FakeInput): Array<PullRequestSnapshot | Error> {
    if (input.primary === undefined) {
        return [pullRequest(), pullRequest()];
    }
    const firstPrimary = input.primary[0];
    if (
        input.primary.length === 1 &&
        firstPrimary !== undefined &&
        !(firstPrimary instanceof Error) &&
        firstPrimary.state === 'OPEN'
    ) {
        return [firstPrimary, firstPrimary];
    }
    return [...input.primary];
}

function fakePort(input: FakeInput = {}) {
    const calls: string[] = [];
    const primary = initialPrimarySnapshots(input);
    const reviewStates = [...(input.reviewStates ?? [])];
    const dependentSets = input.dependentSets?.map((set) => [...set]) ?? [[stacked()], [stacked()]];
    const headCheckRunReads = input.headCheckRunReads?.map((entry) => (entry instanceof Error ? entry : [...entry]));
    const gateProvenanceReads = [...(input.gateProvenanceReads ?? [])];
    const pullRequests = new Map<number, PullRequestSnapshot>();
    if (input.dependents !== undefined) {
        for (const dependent of input.dependents) {
            pullRequests.set(
                dependent.number,
                pullRequest({
                    ...dependent,
                    baseRefOid: 'base',
                })
            );
        }
    }
    if (input.pullRequests !== undefined) {
        for (const item of input.pullRequests) {
            pullRequests.set(
                item.number,
                'headRefName' in item && !('mergeable' in item) ? pullRequest({ ...item, baseRefOid: 'base' }) : item
            );
        }
    }
    for (const set of dependentSets) {
        for (const dependent of set) {
            if (!pullRequests.has(dependent.number)) {
                pullRequests.set(
                    dependent.number,
                    pullRequest({
                        ...dependent,
                        baseRefOid: 'base',
                    })
                );
            }
        }
    }
    let lastDependents = dependentSets.at(-1) ?? [];
    let failedAddReceipt = false;
    let failedRetarget = false;
    let primaryBaseRefName: string | undefined;
    let primaryBody: string | undefined;
    let reviewStateAfterReceipt: ReviewState | undefined;
    let lastPrimary: PullRequestSnapshot | undefined;
    let mergedPrimary: PullRequestSnapshot | undefined;
    let persistedReceiptAuthority = input.persistedReceiptAuthority;
    const receipts = [...(input.receipts ?? [])];
    const lintLedgerCrossings = [...(input.lintLedgerCrossings ?? [])];
    const lintLedgerReads: string[] = [];
    const measurementRunReads = input.ledgerMeasurementRunReads?.slice() ?? [[]];
    let measurementRuns = measurementRunReads[0] ?? [];
    const outsideWindow = new Set(input.ledgerMeasurementOutsideWindow ?? []);
    const measurementListings: string[] = [];
    const port: DeliveryPort & {
        deliveryReceipts: (number: number) => DeliveryReceiptComment[];
        addDeliveryReceipt: (number: number, body: string) => DeliveryReceiptComment;
    } = {
        fetch: () => calls.push('fetch'),
        waitForMergeability: () => {
            calls.push('wait-for-mergeability');
        },
        liveDeliveryTarget: () => ({
            main: MEASURED_MAIN,
            head: lastPrimary?.headRefOid ?? 'head',
        }),
        lintLedgerCrossing: (pair) => {
            lintLedgerReads.push(pair.head);
            return lintLedgerCrossings.shift() ?? { main: MEASURED_MAIN, mergeBase: 'merge-base', paths: [] };
        },
        lintLedgerCrossingSince: (measuredMain, main, headRefOid) => {
            calls.push(`crossing-since:${measuredMain}:${main}:${headRefOid}`);
            return (
                input.crossingsSince?.[measuredMain] ?? { ancestor: true, paths: [], transitiveBaselineChanged: false }
            );
        },
        liveLedgerMeasurementRuns: () => {
            measurementListings.push('live');
            measurementRuns =
                (measurementRunReads.length > 1 ? measurementRunReads.shift() : measurementRunReads[0]) ?? [];
            return structuredClone(measurementRuns.filter((run) => run.status !== 'completed'));
        },
        ledgerMeasurementPairRuns: (pair) => {
            const branch = `ledger-measurement/${pair.head}/${pair.main}`;
            measurementListings.push(`pair:${branch}`);
            return structuredClone(measurementRuns.filter((run) => run.headBranch === branch));
        },
        ledgerMeasurementRuns: () => {
            measurementListings.push('recent');
            return structuredClone(measurementRuns.filter((run) => !outsideWindow.has(run.id)));
        },
        ledgerMeasurementJobs: (run) =>
            structuredClone(
                input.ledgerMeasurementJobs?.[run.id] ?? {
                    appNodeId: GITHUB_ACTIONS_APP,
                    jobs: [{ name: 'Measure the lint ledgers', conclusion: 'success' }],
                }
            ),
        pullRequest: (number) => {
            if (number === 42) {
                const next = primary.shift() ?? mergedPrimary ?? input.steadyPrimary;
                if (next === undefined) {
                    throw new Error('missing primary fixture');
                }
                if (next instanceof Error) {
                    throw next;
                }
                const snapshot = {
                    ...next,
                    ...(primaryBaseRefName === undefined ? {} : { baseRefName: primaryBaseRefName }),
                    ...(primaryBody === undefined || next.state === 'MERGED' ? {} : { body: primaryBody }),
                };
                lastPrimary = snapshot;
                return snapshot;
            }
            const current = pullRequests.get(number);
            if (current === undefined) {
                throw new Error(`missing PR #${number} fixture`);
            }
            return current;
        },
        gateRequiredCheckNames: () => {
            calls.push('gate-required-check-names');
            const required = input.gateRequiredCheckNames ?? gatingCheckNames;
            if (required instanceof Error) {
                throw required;
            }
            return required;
        },
        gateRequiredSkipAliases: () => {
            const aliases = input.gateRequiredSkipAliases ?? gatingSkipAliases;
            if (aliases instanceof Error) {
                throw aliases;
            }
            return aliases;
        },
        requiredStatusCheckContexts: () => {
            calls.push('required-status-check-contexts');
            const required = input.requiredStatusCheckContexts ?? ['Gate'];
            if (required instanceof Error) {
                throw required;
            }
            return required;
        },
        /**
         * The primary head defaults to one successful Gate run so advisory delivery cases that do not
         * care about CI observation still exercise a complete snapshot. Cases that need an unreadable
         * or non-success snapshot supply it explicitly, and any non-primary read still throws.
         */
        headCheckRuns: (number, headRefOid) => {
            calls.push(`checks:${number}:${headRefOid}`);
            const runs =
                number === 42 ? (headCheckRunReads?.shift() ?? input.headCheckRuns ?? [checkRun()]) : undefined;
            if (runs === undefined) {
                throw new Error(`PR #${number} check rollup is unreadable`);
            }
            if (runs instanceof Error) {
                throw runs;
            }
            return structuredClone(runs);
        },
        gateProvenance: (number, headRefOid) => {
            calls.push(`gate-provenance:${number}:${headRefOid}`);
            const facts = gateProvenanceReads.shift() ?? input.gateProvenance ?? cleanGateProvenance(headRefOid);
            if (facts instanceof Error) {
                throw facts;
            }
            return structuredClone(facts);
        },
        reviewState: (number, expectedHead) => {
            calls.push(`review:${number}:${expectedHead}`);
            return (
                reviewStateAfterReceipt ??
                reviewStates.shift() ??
                input.review ?? {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: 'APPROVED',
                    unresolvedThreads: 0,
                }
            );
        },
        reviewBundleDeliveryAuthorization: (number, head) => {
            calls.push(`delivery-authorization:${number}:${head}`);
            return input.deliveryAuthorization ?? { kind: 'legacy' };
        },
        dependents: (baseBranch) => {
            const next = dependentSets.shift();
            if (next !== undefined) {
                lastDependents = next;
                for (const dependent of next) {
                    if (!pullRequests.has(dependent.number)) {
                        pullRequests.set(
                            dependent.number,
                            pullRequest({
                                ...dependent,
                                baseRefOid: 'base',
                            })
                        );
                    }
                }
            }
            return lastDependents.filter((dependent) => {
                const pr = pullRequests.get(dependent.number);
                if (pr !== undefined && baseBranch !== undefined) {
                    return pr.baseRefName === baseBranch;
                }
                if (baseBranch !== undefined) {
                    return dependent.baseRefName === baseBranch;
                }
                return true;
            });
        },
        repositoryDeletesMergedBranches: () => input.deletesMergedBranches ?? false,
        mergeCommitMessage: (oid) => {
            calls.push(`merge-commit-message:${oid}`);
            const message = input.mergeCommitMessages?.[oid];
            if (message === undefined) {
                throw new Error(`missing merge commit ${oid} fixture`);
            }
            return message;
        },
        merge: (number, pair, hasDependents, expectedTitle, expectedMessage) => {
            const head = pair.head;
            calls.push(`merge:${number}:${head}`);
            calls.push(`merge-has-dependents:${hasDependents}`);
            calls.push(`merge-title:${expectedTitle ?? 'none'}`);
            calls.push(`merge-message:${expectedMessage ?? 'none'}`);
            if (lastPrimary === undefined) {
                throw new Error('merge requires a primary snapshot');
            }
            mergedPrimary = {
                ...lastPrimary,
                state: 'MERGED',
                mergedByActorNodeId:
                    input.mergedByActorNodeIdAfterMerge === undefined
                        ? AUTHOR_BOT_NODE_ID
                        : input.mergedByActorNodeIdAfterMerge,
                ...input.mergedPrimaryAfterMerge,
            };
        },
        retarget: (number, base) => {
            calls.push(`retarget:${number}:${base}`);
            if (input.failRetargetOnce === number && !failedRetarget) {
                failedRetarget = true;
                throw new Error(`retarget ${number} failed`);
            }
            const current = pullRequests.get(number);
            if (current === undefined) {
                throw new Error(`missing PR #${number} fixture`);
            }
            pullRequests.set(number, { ...current, baseRefName: base });
        },
        deliveryReceipts: (number) => {
            calls.push(`receipts:${number}`);
            primaryBaseRefName = input.primaryBaseRefNameOnReceiptRead ?? primaryBaseRefName;
            primaryBody = input.primaryBodyOnReceiptRead ?? primaryBody;
            reviewStateAfterReceipt = input.reviewStateOnReceiptRead ?? reviewStateAfterReceipt;
            return structuredClone(receipts);
        },
        deliveryReceiptProof: (number) => {
            const proof =
                input.deliveryReceiptProof ?? deliveryReceiptProofForIds(receipts.map((receipt) => receipt.id));
            const normalizedProof = {
                ...proof,
                commentIds: proof.commentIds ?? receipts.map((receipt) => receipt.id),
                editedCommentIds: proof.editedCommentIds ?? [],
            };
            calls.push(`receipt-proof:${number}:${proof.totalCount}:${proof.latestCommentId ?? 'none'}`);
            return normalizedProof;
        },
        addDeliveryReceipt: (number, receiptBody) => {
            calls.push(`add-receipt:${number}`);
            const createdAt = new Date(Date.UTC(2026, 7, 21, 0, 0, receipts.length)).toISOString();
            const receipt = {
                id: `IC_delivery_${number}_${receipts.length + 1}`,
                body: receiptBody,
                authorNodeId: AUTHOR_BOT_NODE_ID,
                authorLogin: 'renamed-author[bot]',
                authorType: 'Bot',
                createdAt,
                updatedAt: createdAt,
            };
            receipts.push(receipt);
            if (input.failAddReceiptOnce && !failedAddReceipt) {
                failedAddReceipt = true;
                throw new Error('delivery receipt response was lost');
            }
            return structuredClone(receipt);
        },
        readDeliveryReceiptAuthority: () => {
            calls.push(`receipt-authority:read:${authorityTrace(persistedReceiptAuthority)}`);
            return persistedReceiptAuthority;
        },
        writeDeliveryReceiptAuthority: (number, authority, expectedCurrent) => {
            if (
                expectedCurrent !== undefined &&
                !sameReceiptAuthorityExpectation(persistedReceiptAuthority, expectedCurrent)
            ) {
                throw new Error(`PR #${number} delivery receipt authority could not be stored`);
            }
            calls.push(`receipt-authority:write:${authorityTrace(authority)}`);
            persistedReceiptAuthority = authority;
        },
        clearDeliveryReceiptAuthority: (number, expectedCurrent) => {
            if (
                expectedCurrent !== undefined &&
                !sameReceiptAuthorityExpectation(persistedReceiptAuthority, expectedCurrent)
            ) {
                throw new Error(`PR #${number} delivery receipt authority could not be cleared`);
            }
            calls.push(`receipt-authority:clear:${authorityTrace(persistedReceiptAuthority)}`);
            persistedReceiptAuthority = undefined;
        },
        log: (message) => calls.push(message),
    };
    const tracker: TrackerCompletionPort = {
        complete: (issueNumber: number) => {
            calls.push(`complete:${issueNumber}`);
        },
    };
    fixtureHeadForPort.set(port, () => {
        const open = primary.find(
            (entry) => !(entry instanceof Error) && entry.state === 'OPEN' && entry.mergeable !== 'UNKNOWN'
        );
        if (open === undefined || open instanceof Error) {
            return input.steadyPrimary?.headRefOid ?? 'head';
        }
        return open.headRefOid;
    });
    return {
        port,
        calls,
        tracker,
        receipts,
        persistedReceiptAuthority: () => persistedReceiptAuthority,
        pullRequests,
        lintLedgerReads,
        measurementListings,
    };
}

function deliverPullRequest(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort = {
        complete: (issueNumber: number) => expect.fail(`unexpected issue completion: ${issueNumber}`),
    },
    markRemoteMutationKnownAbsent?: () => void
): string {
    const report = manualReportFixture(fixtureHeadForPort.get(port)?.() ?? 'head');
    return deliverPullRequestWithTracker(number, port, tracker, markRemoteMutationKnownAbsent, report);
}

function deliverPullRequestWithRequiredCi(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort = {
        complete: (issueNumber: number) => expect.fail(`unexpected issue completion: ${issueNumber}`),
    }
): void {
    const report = manualReportFixture(fixtureHeadForPort.get(port)?.() ?? 'head');
    deliverPullRequestWithRequiredCiAndTracker(number, port, tracker, undefined, report);
}

function initializeDeliveryLockRepository(root: string): void {
    execFileSync('git', ['init', '--quiet'], { cwd: root });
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

function readDeliveryLockOid(root: string, number: number): string {
    return execFileSync('git', ['rev-parse', '--verify', `refs/sourdaw/delivery/pr-${number}`], {
        cwd: root,
        encoding: 'utf8',
    }).trim();
}

function readDeliveryLockOwner(root: string, number: number): Record<string, unknown> {
    const blob = execFileSync('git', ['cat-file', 'blob', readDeliveryLockOid(root, number)], {
        cwd: root,
        encoding: 'utf8',
    });
    return JSON.parse(blob) as Record<string, unknown>;
}

/**
 * A `git init`-backed temp repository can leave file handles closing asynchronously on some
 * platforms, so a bare `rmSync` on its directory can race an in-flight close and throw `ENOTEMPTY`.
 * Retrying, as the rest of the suite already does for its own temp-dir cleanups, absorbs that race
 * instead of flaking.
 */
function removeTemporaryGitRepository(root: string): void {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

function deliveryLockExists(root: string, number: number): boolean {
    try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/sourdaw/delivery/pr-${number}`], {
            cwd: root,
            stdio: 'ignore',
        });
        return true;
    } catch {
        return false;
    }
}

function shellMergeRejection(status: '409' | '422'): DeliveryMergeRejectedError {
    const shell: ShellRunner = {
        capture: (_command, args) => {
            if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                return liveTargetResponse();
            }
            if (args.join(' ') === 'api repos/jcosta33/sourdaw') {
                return mergeSettings({
                    allow_merge_commit: false,
                    allow_rebase_merge: false,
                    allow_squash_merge: true,
                    delete_branch_on_merge: false,
                });
            }
            if (args.includes('repos/jcosta33/sourdaw/pulls/42/merge')) {
                throw new Error(`gh: HTTP ${status}: merge refused`);
            }
            throw new Error(`unexpected capture: ${args.join(' ')}`);
        },
        run: () => undefined,
    };

    try {
        shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).merge(
            42,
            { head: 'a'.repeat(40), main: MEASURED_MAIN },
            false
        );
    } catch (error) {
        if (error instanceof DeliveryMergeRejectedError) {
            return error;
        }
        throw error;
    }
    return expect.fail('expected merge rejection');
}

describe('pull-request delivery', () => {
    it('journals a fenced delivery owner and records the first remote mutation attempt', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-owner-journal-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);

        try {
            await withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationAttempt }) => {
                const prepared = readDeliveryLockOid(root, 42);
                expect(readDeliveryLockOwner(root, 42)).toMatchObject({
                    version: 4,
                    operation: 'delivery',
                    number: 42,
                    pid: process.pid,
                    ownerFence: { kind: 'pgid', pgid: process.pid, leaderStartedAt: 'owner-process-start' },
                    mutation: { phase: 'prepared', epoch: 0 },
                });

                markRemoteMutationAttempt();

                expect(readDeliveryLockOid(root, 42)).not.toBe(prepared);
                expect(readDeliveryLockOwner(root, 42)).toMatchObject({
                    version: 4,
                    operation: 'delivery',
                    number: 42,
                    pid: process.pid,
                    ownerFence: { kind: 'pgid', pgid: process.pid, leaderStartedAt: 'owner-process-start' },
                    mutation: { phase: 'remote-mutation-attempted', epoch: 1 },
                });
            });
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it.each([
        ['releases the lock after definitive HTTP 422', '422', false],
        ['retains the lock and refuses reacquisition after ambiguous HTTP 409', '409', true],
    ] as const)('%s', { timeout: 30_000 }, async (_label, status, retainsLock) => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-rejection-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, tracker } = fakePort({ dependentSets: [[], []] });
        const rejection = shellMergeRejection(status);
        port.merge = () => {
            throw rejection;
        };

        try {
            await expect(
                withPullRequestDeliveryLock(
                    root,
                    42,
                    async ({ markRemoteMutationAttempt, markRemoteMutationKnownAbsent }) => {
                        markRemoteMutationAttempt();
                        deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                    }
                )
            ).rejects.toBe(rejection);
            expect(deliveryLockExists(root, 42)).toBe(retainsLock);
            if (retainsLock) {
                await expect(withPullRequestDeliveryLock(root, 42, async () => undefined)).rejects.toThrow(
                    /mutation lock held/
                );
            }
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    });

    it('queries review actor IDs through typed Bot and User fragments', () => {
        const source = readFileSync(join(import.meta.dirname, '../pullRequestReviewState.ts'), 'utf8');
        expect(source).not.toMatch(/\bauthor\s*\{\s*id\b/);
        expect(source.match(/author\{login __typename \.\.\. on Bot\{id\} \.\.\. on User\{id\}\}/g)).toHaveLength(1);
    });

    it('completes the canonical Closes issue only after merge and dependent retargeting', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('complete:2372');
        expect(calls.indexOf('complete:2372')).toBeGreaterThan(calls.indexOf('merge:42:head'));
        expect(calls.indexOf('complete:2372')).toBeGreaterThan(calls.indexOf('retarget:43:main'));
    });

    it('fetches the first observed main when it advanced after the startup fetch', () => {
        const { port, calls, tracker } = fakePort();
        const newer = 'c'.repeat(40);
        let fetchedMain = MEASURED_MAIN;
        port.fetch = () => {
            calls.push('fetch');
            if (calls.filter((call) => call === 'fetch').length > 1) {
                fetchedMain = newer;
            }
        };
        port.liveDeliveryTarget = () => ({ head: 'head', main: newer });
        port.lintLedgerCrossing = (pair) => {
            if (pair.main !== fetchedMain) {
                throw new Error('main commit is not available locally');
            }
            return { main: pair.main, mergeBase: pair.main, paths: [] };
        };

        deliverPullRequest(42, port, tracker);

        expect(fetchedMain).toBe(newer);
        expect(calls).toContain('merge:42:head');
    });

    it('proves the advanced main before writing a receipt', () => {
        const { port, calls, tracker } = fakePort();
        const newer = 'c'.repeat(40);
        let observations = 0;
        const proved: string[] = [];
        port.liveDeliveryTarget = () => ({ head: 'head', main: observations++ === 0 ? MEASURED_MAIN : newer });
        port.lintLedgerCrossing = (pair) => {
            proved.push(pair.main);
            calls.push(`prove:${pair.main}`);
            return { main: pair.main, mergeBase: pair.main, paths: [] };
        };

        deliverPullRequest(42, port, tracker);

        expect(proved).toEqual([MEASURED_MAIN, newer, newer]);
        expect(calls.indexOf(`prove:${newer}`)).toBeLessThan(calls.indexOf('add-receipt:42'));
        expect(calls).toContain('merge:42:head');
    });

    it('rechecks ledger admission when the pair is unchanged', () => {
        const { port, calls, tracker } = fakePort();
        let reads = 0;
        port.lintLedgerCrossing = (pair) => ({
            main: ++reads === 1 ? pair.main : 'c'.repeat(40),
            mergeBase: pair.main,
            paths: [],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow('lint ledger proof has a different main');
        expect(reads).toBe(2);
        expect(calls.some((call) => call.startsWith('merge:'))).toBe(false);
    });

    it('refuses an unbound ledger proof on the advanced main before writing a receipt', () => {
        const { port, calls, tracker } = fakePort();
        const newer = 'c'.repeat(40);
        let observations = 0;
        port.liveDeliveryTarget = () => ({ head: 'head', main: observations++ === 0 ? MEASURED_MAIN : newer });
        port.lintLedgerCrossing = (pair) => ({
            main: pair.main === newer ? MEASURED_MAIN : pair.main,
            mergeBase: pair.main,
            paths: [],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow('lint ledger proof has a different main');
        expect(calls.some((call) => call.startsWith('add-receipt:') || call.startsWith('merge:'))).toBe(false);
    });

    it.each(['main', 'head'] as const)('refuses a changed %s immediately before the merge request', (changed) => {
        const requests: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                requests.push(args);
                if (args.includes('repos/jcosta33/sourdaw')) {
                    return mergeSettings({
                        allow_merge_commit: false,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                }
                return liveTargetResponse(
                    changed === 'head' ? 'c'.repeat(40) : 'a'.repeat(40),
                    changed === 'main' ? 'c'.repeat(40) : MEASURED_MAIN
                );
            },
            run: () => expect.fail('unexpected write'),
        };
        const port = shellPort('jcosta33/sourdaw', shell, {
            mergeCapture: () => expect.fail('must not send PUT'),
            markRemoteMutationAttempt: () => expect.fail('must not mark a mutation'),
        });

        expect(() => port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false)).toThrow(
            expect.objectContaining({
                message: 'live delivery pair changed before merge',
                certainty: changed === 'main' ? 'main-moved' : 'ambiguous',
            })
        );
        expect(requests.some((args) => args.includes('PUT'))).toBe(false);
    });

    it('retains the journaled owner and prepared receipt when the head changes after a lost receipt response', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-drift-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const head = 'a'.repeat(40);
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({ dependentSets: [[], []] });
        let merged = false;
        port.pullRequest = () => {
            if (merged) {
                return pullRequest({ headRefOid: head, state: 'MERGED', mergedByActorNodeId: AUTHOR_BOT_NODE_ID });
            }
            return pullRequest({ headRefOid: head });
        };
        port.liveDeliveryTarget = () => ({ head, main: MEASURED_MAIN });
        fixtureHeadForPort.set(port, () => head);
        const shell: ShellRunner = {
            capture: (_command, args) => {
                if (args.includes('repos/jcosta33/sourdaw')) {
                    return mergeSettings({
                        allow_merge_commit: false,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                }
                return liveTargetResponse('d'.repeat(40), MEASURED_MAIN);
            },
            run: () => expect.fail('unexpected write'),
        };
        port.merge = shellPort('jcosta33/sourdaw', shell, {
            mergeCapture: () => expect.fail('must not send PUT'),
        }).merge;

        try {
            await expect(
                withPullRequestDeliveryLock(
                    root,
                    42,
                    async ({ markRemoteMutationAttempt, markRemoteMutationKnownAbsent }) => {
                        const addReceipt = port.addDeliveryReceipt;
                        port.addDeliveryReceipt = (number, body) => {
                            markRemoteMutationAttempt();
                            addReceipt(number, body);
                            throw new Error('delivery receipt response was lost');
                        };
                        deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                    }
                )
            ).rejects.toThrow('live delivery pair changed before merge');
            const owner = readDeliveryLockOid(root, 42);
            expect(readDeliveryLockOwner(root, 42)).toMatchObject({
                number: 42,
                mutation: { phase: 'remote-mutation-attempted', epoch: 1 },
            });
            expect(persistedReceiptAuthority()?.phase).toBe('prepared');
            expect(receipts).toHaveLength(1);
            expect(calls).not.toContain(`merge:42:${head}`);
            await expect(withPullRequestDeliveryLock(root, 42, async () => undefined)).rejects.toThrow(
                /mutation lock held/
            );
            expect(readDeliveryLockOid(root, 42)).toBe(owner);
            const receipt = receipts[0]!;
            let reads = 0;
            await expect(
                runDeliverCli(['--recover-lock', '42', '--owner', owner], {
                    recovery: {
                        trustedLauncher: { primaryRoot: root, gitPath: 'git', ghPath: 'gh' },
                        authenticateAuthor: async () => ({
                            minted: { actorNodeId: AUTHOR_BOT_NODE_ID },
                            session: { configDir: root, env: {}, dispose: () => undefined },
                        }),
                        repositoryName: () => 'jcosta33/sourdaw',
                        readJournaledRemoteState: () => {
                            reads += 1;
                            return {
                                state: 'open',
                                head,
                                merged: false,
                                receipts: [{ id: 123, authorNodeId: receipt.authorNodeId!, body: receipt.body }],
                            };
                        },
                        ownerFenceIsLive: () => false,
                        currentOwnerFence: () => ({ kind: 'pid', pid: process.pid, startedAt: 'recovering-process' }),
                    },
                })
            ).resolves.toBe(0);
            expect(reads).toBe(2);
            expect(deliveryLockExists(root, 42)).toBe(false);
            port.merge = () => {
                merged = true;
            };
            await withPullRequestDeliveryLock(
                root,
                42,
                async ({ markRemoteMutationAttempt, markRemoteMutationKnownAbsent }) => {
                    markRemoteMutationAttempt();
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                }
            );
            expect(receipts).toHaveLength(1);
            expect(receipts[0]?.id).toBe(receipt.id);
            expect(persistedReceiptAuthority()).toMatchObject({ phase: 'terminal', receiptId: receipt.id });
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('refuses a mismatched ledger proof for a newly observed main', () => {
        const { port, calls, tracker } = fakePort();
        const newer = 'c'.repeat(40);
        let observations = 0;
        const proved: string[] = [];
        port.liveDeliveryTarget = () => ({ head: 'head', main: observations++ < 2 ? MEASURED_MAIN : newer });
        port.lintLedgerCrossing = (pair) => {
            proved.push(pair.main);
            return { main: pair.main === newer ? MEASURED_MAIN : pair.main, mergeBase: pair.main, paths: [] };
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow('lint ledger proof has a different main');
        expect(proved).toEqual([MEASURED_MAIN, newer]);
        expect(calls.some((call) => call.startsWith('merge:'))).toBe(false);
    });

    it('judges lint-ledger crossings on the initial and final heads and merges a clean pull request', () => {
        const { port, calls, tracker, lintLedgerReads } = fakePort();

        deliverPullRequest(42, port, tracker);

        expect(lintLedgerReads).toEqual(['head', 'head']);
        expect(calls).toContain('merge:42:head');
    });

    describe('lint-ledger crossing measurement', () => {
        const HEAD = 'b'.repeat(40);
        const OLDER_HEAD = 'c'.repeat(40);
        const OLDER_MAIN = 'd'.repeat(40);
        const NEWER_MAIN = 'e'.repeat(40);
        const WORKFLOW = '.github/workflows/ledger-measurement.yml';
        const RUN_URL = 'https://github.com/jcosta33/sourdaw/actions/runs/7001';
        const PREFIX = 'PR #42 crosses lint-ledger-bound paths src/a.ts; ledger measurement';

        function crossing(overrides: Partial<LintLedgerCrossing> = {}): LintLedgerCrossing {
            return { main: MEASURED_MAIN, mergeBase: 'merge-base', paths: ['src/a.ts'], ...overrides };
        }

        /** A run on its pair branch: the branch follows `headSha` unless the row overrides it. */
        function measurementRun(overrides: Partial<LedgerMeasurementRun> = {}): LedgerMeasurementRun {
            const headSha = overrides.headSha ?? MEASURED_MAIN;
            return {
                id: 7001,
                runNumber: 11,
                runAttempt: 1,
                path: WORKFLOW,
                event: 'workflow_dispatch',
                headBranch: `ledger-measurement/${HEAD}/${headSha}`,
                headSha,
                displayTitle: `Ledger measurement ${HEAD}`,
                status: 'completed',
                conclusion: 'success',
                htmlUrl: RUN_URL,
                checkSuiteId: 9001,
                ...overrides,
            };
        }

        function crossingDelivery(input: FakeInput = {}) {
            return fakePort({
                primary: [pullRequest({ headRefOid: HEAD }), pullRequest({ headRefOid: HEAD })],
                lintLedgerCrossings: [crossing(), crossing()],
                ...input,
            });
        }

        function thrown(run: () => void): Error {
            try {
                run();
            } catch (error) {
                if (error instanceof Error) {
                    return error;
                }
                throw error;
            }
            throw new Error('delivery was not refused');
        }

        /** The pair deliver asked the coordinator to dispatch, read from the refusal it threw. */
        function requiredDispatch(run: () => void): LedgerMeasurementDispatchRequired {
            const error = thrown(run);
            if (!(error instanceof LedgerMeasurementDispatchRequired)) {
                throw error;
            }
            return error;
        }

        const dispatchedOnMeasuredMain =
            `${PREFIX} ${WORKFLOW} for head ${HEAD} on main ${MEASURED_MAIN} is dispatched; ` +
            'rerun deliver after it completes';

        function refusedExactPair(reason: string, url = RUN_URL): string {
            return (
                `${PREFIX} ${url} for head ${HEAD} on main ${MEASURED_MAIN} ${reason}, and deliver never ` +
                're-dispatches a measured pair; merge current main into the lane and publish so a fresh Gate ' +
                'measures the combination'
            );
        }

        function expectNoMerge(calls: string[]): void {
            expect(calls.some((call) => call.startsWith('add-receipt:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('merge:'))).toBe(false);
        }

        function expectDispatchOfMeasuredMain(run: () => void, calls: string[]): void {
            const required = requiredDispatch(run);
            expect(required.pair).toEqual({ head: HEAD, main: MEASURED_MAIN });
            expect(required.message).toBe(dispatchedOnMeasuredMain);
            expectNoMerge(calls);
        }

        function expectFinalRefusal(run: () => void, calls: string[], message: string): void {
            const error = thrown(run);
            expect(error).not.toBeInstanceOf(LedgerMeasurementDispatchRequired);
            expect(error.message).toBe(message);
            expectNoMerge(calls);
        }

        it('admits an empty crossing without reading or dispatching any measurement', () => {
            const { port, calls, tracker } = fakePort({
                ledgerMeasurementRunReads: [[measurementRun({ conclusion: 'failure' })]],
            });

            deliverPullRequest(42, port, tracker);

            expect(calls.some((call) => call.startsWith('crossing-since:'))).toBe(false);
            expect(calls).toContain('merge:42:head');
        });

        it('admits a successful measurement of the exact head on the exact main', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun()]],
            });

            deliverPullRequest(42, port, tracker);

            expect(calls).toContain(`merge:42:${HEAD}`);
        });

        it('admits a successful measurement on an older ancestor main that main has not crossed since', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun({ headSha: OLDER_MAIN })]],
            });

            deliverPullRequest(42, port, tracker);

            expect(calls).toContain(`crossing-since:${OLDER_MAIN}:${MEASURED_MAIN}:${HEAD}`);
            expect(calls).toContain(`merge:42:${HEAD}`);
        });

        it('asks for one dispatch of the exact pair when nothing measured the head', () => {
            const { port, calls, tracker } = crossingDelivery();

            expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
        });

        it.each(['queued', 'in_progress'])('waits without dispatching while a run of the head is %s', (status) => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [
                    [
                        measurementRun(),
                        measurementRun({ id: 7002, runNumber: 12, headSha: OLDER_MAIN, status, conclusion: null }),
                    ],
                ],
            });

            expectFinalRefusal(
                () => deliverPullRequest(42, port, tracker),
                calls,
                `${PREFIX} ${RUN_URL} for head ${HEAD} on main ${OLDER_MAIN} is ${status}; rerun deliver after it completes`
            );
        });

        it('refuses a failed first attempt of the exact pair as final and never dispatches it again', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun({ conclusion: 'failure' })]],
            });

            expectFinalRefusal(
                () => deliverPullRequest(42, port, tracker),
                calls,
                refusedExactPair('concluded failure')
            );
        });

        it.each(['cancelled', 'timed_out', 'startup_failure', 'skipped', 'neutral', 'stale', 'action_required'])(
            'ignores a %s run of the exact pair and asks to dispatch it again',
            (conclusion) => {
                const { port, calls, tracker } = crossingDelivery({
                    ledgerMeasurementRunReads: [[measurementRun({ conclusion })]],
                });

                expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
            }
        );

        it.each<[string, LedgerMeasurementJobs]>([
            [
                'skipped',
                { appNodeId: GITHUB_ACTIONS_APP, jobs: [{ name: 'Measure the lint ledgers', conclusion: 'skipped' }] },
            ],
            ['absent', { appNodeId: GITHUB_ACTIONS_APP, jobs: [] }],
            [
                'duplicated',
                {
                    appNodeId: GITHUB_ACTIONS_APP,
                    jobs: [
                        { name: 'Measure the lint ledgers', conclusion: 'success' },
                        { name: 'Measure the lint ledgers', conclusion: 'success' },
                    ],
                },
            ],
            [
                'run by another app',
                { appNodeId: 'MDM6QXBwOTk5', jobs: [{ name: 'Measure the lint ledgers', conclusion: 'success' }] },
            ],
        ])(
            'ignores a success of the exact pair whose measurement job is %s and asks to dispatch again',
            (_label, jobs) => {
                const { port, calls, tracker } = crossingDelivery({
                    ledgerMeasurementRunReads: [[measurementRun()]],
                    ledgerMeasurementJobs: { 7001: jobs },
                });

                expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
            }
        );

        it('admits a success of the exact pair after an earlier cancelled run of it', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [
                    [
                        measurementRun({ conclusion: 'cancelled' }),
                        measurementRun({ id: 7002, runNumber: 12, htmlUrl: `${RUN_URL}2` }),
                    ],
                ],
            });

            deliverPullRequest(42, port, tracker);

            expect(calls).toContain(`merge:42:${HEAD}`);
        });

        it.each([
            ['older', 11, 12],
            ['newer', 12, 11],
        ])('refuses a pair whose failure is %s than its success, naming the failure', (_label, failed, succeeded) => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [
                    [
                        measurementRun({ conclusion: 'failure', runNumber: failed }),
                        measurementRun({ id: 7002, runNumber: succeeded, htmlUrl: `${RUN_URL}2` }),
                    ],
                ],
            });

            expectFinalRefusal(
                () => deliverPullRequest(42, port, tracker),
                calls,
                refusedExactPair('concluded failure')
            );
        });

        it('refuses a rerun measurement of the exact pair as final', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun({ runAttempt: 2 })]],
            });

            expectFinalRefusal(
                () => deliverPullRequest(42, port, tracker),
                calls,
                refusedExactPair('was rerun (attempt 2); a rerun never retires a measurement')
            );
        });

        it.each<[string, Partial<LedgerMeasurementRun>, string]>([
            ['a failed first attempt', { conclusion: 'failure' }, 'concluded failure'],
            ['a rerun', { runAttempt: 2 }, 'was rerun (attempt 2); a rerun never retires a measurement'],
        ])(
            'refuses %s of the exact pair from before the recent window, naming it, and never dispatches the pair',
            (_label, overrides, reason) => {
                const oldUrl = 'https://github.com/jcosta33/sourdaw/actions/runs/6001';
                const { port, calls, tracker, measurementListings } = crossingDelivery({
                    ledgerMeasurementRunReads: [
                        [measurementRun({ id: 6001, runNumber: 3, htmlUrl: oldUrl, ...overrides })],
                    ],
                    ledgerMeasurementOutsideWindow: [6001],
                });

                expectFinalRefusal(
                    () => deliverPullRequest(42, port, tracker),
                    calls,
                    refusedExactPair(reason, oldUrl)
                );
                expect(measurementListings).toContain(`pair:ledger-measurement/${HEAD}/${MEASURED_MAIN}`);
            }
        );

        it('never admits an older main whose failure predates the recent window, though a later success is recent', () => {
            const { port, calls, tracker, measurementListings } = crossingDelivery({
                ledgerMeasurementRunReads: [
                    [
                        measurementRun({ id: 6001, runNumber: 3, headSha: OLDER_MAIN, conclusion: 'failure' }),
                        measurementRun({ id: 7002, runNumber: 12, headSha: OLDER_MAIN }),
                    ],
                ],
                ledgerMeasurementOutsideWindow: [6001],
            });

            expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
            expect(measurementListings).toContain(`pair:ledger-measurement/${HEAD}/${OLDER_MAIN}`);
            expect(calls.some((call) => call.startsWith('crossing-since:'))).toBe(false);
        });

        it('waits on a live run of the head that predates the recent window', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [
                    [measurementRun({ id: 6001, headSha: OLDER_MAIN, status: 'queued', conclusion: null })],
                ],
                ledgerMeasurementOutsideWindow: [6001],
            });

            expectFinalRefusal(
                () => deliverPullRequest(42, port, tracker),
                calls,
                `${PREFIX} ${RUN_URL} for head ${HEAD} on main ${OLDER_MAIN} is queued; rerun deliver after it completes`
            );
        });

        it.each<[string, Partial<LedgerMeasurementRun>[]]>([
            ['a rerun', [{ headSha: OLDER_MAIN, runAttempt: 2 }]],
            ['a failure', [{ headSha: OLDER_MAIN, conclusion: 'failure' }]],
            [
                'a failure then a success',
                [
                    { headSha: OLDER_MAIN, conclusion: 'failure' },
                    { id: 7002, runNumber: 12, headSha: OLDER_MAIN },
                ],
            ],
        ])('never admits an older main settled by %s and asks to dispatch the current pair', (_label, runs) => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [runs.map((overrides) => measurementRun(overrides))],
            });

            expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
            expect(calls.some((call) => call.startsWith('crossing-since:'))).toBe(false);
        });

        it.each<[string, CrossingSinceMeasuredMain]>([
            ['is not an ancestor of main', { ancestor: false, paths: [], transitiveBaselineChanged: false }],
            ['was crossed again since', { ancestor: true, paths: ['src/a.ts'], transitiveBaselineChanged: false }],
            [
                'had its reachability baseline changed since',
                { ancestor: true, paths: [], transitiveBaselineChanged: true },
            ],
        ])('asks to dispatch the current pair when the measured older main %s', (_label, since) => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun({ headSha: OLDER_MAIN })]],
                crossingsSince: { [OLDER_MAIN]: since },
            });

            expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
        });

        it.each<[string, Partial<LedgerMeasurementRun>]>([
            ['an older head', { displayTitle: `Ledger measurement ${OLDER_HEAD}` }],
            ['a different workflow path with the same run-name', { path: '.github/workflows/health-gates.yml' }],
            ['a push event on the right path', { event: 'push' }],
            ['a pull_request event on the right path', { event: 'pull_request' }],
            ['refs/heads/main', { headBranch: 'main' }],
            ['a branch naming a different head', { headBranch: `ledger-measurement/${OLDER_HEAD}/${MEASURED_MAIN}` }],
            ['a branch naming a different main', { headBranch: `ledger-measurement/${HEAD}/${OLDER_MAIN}` }],
            ['no branch', { headBranch: null }],
            ['an unparseable run-name', { displayTitle: 'Ledger measurement' }],
            ['a run-name naming a head prefix', { displayTitle: `Ledger measurement ${HEAD.slice(0, 39)}` }],
            ['a run-name naming the head in upper case', { displayTitle: `Ledger measurement ${HEAD.toUpperCase()}` }],
            ['a run-name with a suffix after the head', { displayTitle: `Ledger measurement ${HEAD} ` }],
            ['a run-name with another prefix of the same length', { displayTitle: `Ledger-measurement ${HEAD}` }],
        ])('never admits a successful run on %s', (_label, overrides) => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun(overrides)]],
            });

            expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
        });

        it('never lets a failed run on another branch settle the exact pair', () => {
            const { port, calls, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun({ conclusion: 'failure', headBranch: 'main' })]],
            });

            expectDispatchOfMeasuredMain(() => deliverPullRequest(42, port, tracker), calls);
        });

        it('refuses when main changed the reachability baseline and nothing measured the pair', () => {
            const { port, calls, tracker } = crossingDelivery({
                lintLedgerCrossings: [crossing({ paths: ['src/hooks/Q.ts'], transitiveBaselineChangedOnMain: true })],
            });

            const required = requiredDispatch(() => deliverPullRequest(42, port, tracker));
            expect(required.message).toBe(
                'PR #42 crosses lint-ledger-bound paths src/hooks/Q.ts (main changed the reachability baseline, ' +
                    `which binds every file under src/ that gate cruises); ledger measurement ${WORKFLOW} for head ` +
                    `${HEAD} on main ${MEASURED_MAIN} is dispatched; rerun deliver after it completes`
            );
            expectNoMerge(calls);
        });

        it('refuses a boundary-row deletion crossing an edit of its from file when nothing measured the pair', () => {
            const from = 'src/modules/Example/useCases/a.ts';
            const { port, calls, tracker } = crossingDelivery({
                lintLedgerCrossings: [crossing({ paths: [from] })],
            });

            const required = requiredDispatch(() => deliverPullRequest(42, port, tracker));
            expect(required.message).toBe(
                `PR #42 crosses lint-ledger-bound paths ${from}; ledger measurement ${WORKFLOW} for head ${HEAD} ` +
                    `on main ${MEASURED_MAIN} is dispatched; rerun deliver after it completes`
            );
            expect(required.pair).toEqual({ head: HEAD, main: MEASURED_MAIN });
            expectNoMerge(calls);
        });

        it('repeats admission against the final main and asks to dispatch when main moved under the measurement', () => {
            const { port, calls, tracker } = crossingDelivery({
                lintLedgerCrossings: [crossing(), crossing({ main: NEWER_MAIN })],
                ledgerMeasurementRunReads: [[measurementRun()]],
                crossingsSince: {
                    [MEASURED_MAIN]: { ancestor: true, paths: ['src/a.ts'], transitiveBaselineChanged: false },
                },
            });

            let observations = 0;
            port.liveDeliveryTarget = () => ({ head: HEAD, main: observations++ < 2 ? MEASURED_MAIN : NEWER_MAIN });
            const required = requiredDispatch(() => deliverPullRequest(42, port, tracker));
            expect(required.pair).toEqual({ head: HEAD, main: NEWER_MAIN });
            expect(calls).toContain(`crossing-since:${MEASURED_MAIN}:${NEWER_MAIN}:${HEAD}`);
            // The final read runs after the delivery receipt is posted, so the refusal leaves that receipt.
            expect(calls.some((call) => call.startsWith('add-receipt:'))).toBe(true);
            expect(calls.some((call) => call.startsWith('merge:'))).toBe(false);
        });

        it('asks for one dispatch per invocation on a stale listing, and the next invocation sees the run pending', () => {
            const first = crossingDelivery({ ledgerMeasurementRunReads: [[]] });

            const required = requiredDispatch(() => deliverPullRequest(42, first.port, first.tracker));
            expect(required.pair).toEqual({ head: HEAD, main: MEASURED_MAIN });
            expect(first.lintLedgerReads).toEqual([HEAD]);

            const next = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun({ status: 'queued', conclusion: null })]],
            });
            expectFinalRefusal(
                () => deliverPullRequest(42, next.port, next.tracker),
                next.calls,
                `${PREFIX} ${RUN_URL} for head ${HEAD} on main ${MEASURED_MAIN} is queued; rerun deliver after it completes`
            );
        });

        it('refuses two runs of the head that share a run number', () => {
            const { port, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun(), measurementRun({ id: 7002 })]],
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                `PR #42 ledger measurements of head ${HEAD} share a run number`
            );
        });

        it('refuses a listing that repeats a run id', () => {
            const { port, tracker } = crossingDelivery({
                ledgerMeasurementRunReads: [[measurementRun(), measurementRun({ runNumber: 12 })]],
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                'PR #42 ledger measurement listing repeats a run id'
            );
        });
    });

    describe('ledger measurement branches', () => {
        const HEAD = 'b'.repeat(40);
        const MAIN = 'c'.repeat(40);
        const OLD_MAIN = 'd'.repeat(40);
        const OTHER = 'e'.repeat(40);
        const PAIR_REF = `refs/heads/ledger-measurement/${HEAD}/${MAIN}`;
        const OLD_REF = `refs/heads/ledger-measurement/${HEAD}/${OLD_MAIN}`;

        function refPort(input: {
            refs?: LedgerMeasurementRef[];
            runs?: Array<Pick<LedgerMeasurementRun, 'headBranch' | 'status'>>;
            mainContains?: boolean;
        }) {
            const calls: string[] = [];
            const port: LedgerMeasurementRefPort = {
                headRefs: (head) => {
                    calls.push(`head-refs:${head}`);
                    return structuredClone(input.refs ?? []);
                },
                liveLedgerMeasurementRuns: () =>
                    (input.runs ?? [])
                        .filter((run) => run.status !== 'completed')
                        .map((run, index) => ({
                            id: index + 1,
                            runNumber: index + 1,
                            runAttempt: 1,
                            path: '.github/workflows/ledger-measurement.yml',
                            event: 'workflow_dispatch',
                            headSha: MAIN,
                            displayTitle: `Ledger measurement ${HEAD}`,
                            conclusion: null,
                            htmlUrl: 'https://github.com/jcosta33/sourdaw/actions/runs/1',
                            checkSuiteId: 1,
                            ...run,
                        })),
                mainContains: (sha) => {
                    calls.push(`main-contains:${sha}`);
                    return input.mainContains ?? true;
                },
                createRef: (ref, sha) => calls.push(`create:${ref}:${sha}`),
                deleteRef: (ref) => calls.push(`delete:${ref}`),
                dispatch: (branch, head) => {
                    calls.push(`dispatch:${branch}:${head}`);
                    return { url: undefined };
                },
                log: () => undefined,
            };
            return { port, calls };
        }

        it('creates the pair branch at the measured main before dispatching on it', () => {
            const { port, calls } = refPort({});

            dispatchLedgerMeasurementOnPairBranch({ head: HEAD, main: MAIN }, port);

            expect(calls).toEqual([
                `main-contains:${MAIN}`,
                `head-refs:${HEAD}`,
                `create:${PAIR_REF}:${MAIN}`,
                `dispatch:ledger-measurement/${HEAD}/${MAIN}:${HEAD}`,
            ]);
        });

        it('reuses a pair branch that already points at the measured main', () => {
            const { port, calls } = refPort({ refs: [{ ref: PAIR_REF, sha: MAIN }] });

            dispatchLedgerMeasurementOnPairBranch({ head: HEAD, main: MAIN }, port);

            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(calls.at(-1)).toBe(`dispatch:ledger-measurement/${HEAD}/${MAIN}:${HEAD}`);
        });

        it('refuses a pair branch that points anywhere else and never moves or dispatches it', () => {
            const { port, calls } = refPort({ refs: [{ ref: PAIR_REF, sha: OTHER }] });

            expect(() => dispatchLedgerMeasurementOnPairBranch({ head: HEAD, main: MAIN }, port)).toThrow(
                `ledger measurement branch ledger-measurement/${HEAD}/${MAIN} points at ${OTHER}, not main ${MAIN}; ` +
                    'deliver never moves a measurement branch'
            );
            expect(calls.some((call) => /^(create|delete|dispatch):/u.test(call))).toBe(false);
        });

        it('refuses a main that origin/main does not contain before touching any branch', () => {
            const { port, calls } = refPort({ mainContains: false });

            expect(() => dispatchLedgerMeasurementOnPairBranch({ head: HEAD, main: MAIN }, port)).toThrow(
                `ledger measurement main ${MAIN} is not origin/main or an ancestor of it`
            );
            expect(calls).toEqual([`main-contains:${MAIN}`]);
        });

        it.each([
            ['a short head', { head: HEAD.slice(1), main: MAIN }],
            ['an upper-case main', { head: HEAD, main: MAIN.toUpperCase() }],
            ['a head with a path separator', { head: `${HEAD.slice(2)}/x`, main: MAIN }],
        ])('refuses a pair with %s before any API call', (_label, pair) => {
            const { port, calls } = refPort({});

            expect(() => dispatchLedgerMeasurementOnPairBranch(pair, port)).toThrow(
                'is not ledger-measurement/<head>/<main> of full commit ids'
            );
            expect(calls).toEqual([]);
        });

        it('dispatches nothing when creating the pair branch fails', () => {
            const { port, calls } = refPort({});
            port.createRef = () => {
                throw new Error('HTTP 422: Reference already exists');
            };

            expect(() => dispatchLedgerMeasurementOnPairBranch({ head: HEAD, main: MAIN }, port)).toThrow(
                'Reference already exists'
            );
            expect(calls.some((call) => call.startsWith('dispatch:'))).toBe(false);
        });

        it('deletes the head’s other pair branches whose runs settled, keeping live ones and foreign names', () => {
            const live = `refs/heads/ledger-measurement/${HEAD}/${OTHER}`;
            const foreign = `refs/heads/ledger-measurement/${HEAD}/notes`;
            const { port, calls } = refPort({
                refs: [
                    { ref: OLD_REF, sha: OLD_MAIN },
                    { ref: live, sha: OTHER },
                    { ref: foreign, sha: OTHER },
                ],
                runs: [
                    { headBranch: `ledger-measurement/${HEAD}/${OLD_MAIN}`, status: 'completed' },
                    { headBranch: `ledger-measurement/${HEAD}/${OTHER}`, status: 'in_progress' },
                ],
            });

            dispatchLedgerMeasurementOnPairBranch({ head: HEAD, main: MAIN }, port);

            expect(calls.filter((call) => call.startsWith('delete:'))).toEqual([`delete:${OLD_REF}`]);
        });

        it('sweeps every settled branch of a delivered head and keeps one whose run is queued', () => {
            const queued = `refs/heads/ledger-measurement/${HEAD}/${OTHER}`;
            const { port, calls } = refPort({
                refs: [
                    { ref: OLD_REF, sha: OLD_MAIN },
                    { ref: PAIR_REF, sha: MAIN },
                    { ref: queued, sha: OTHER },
                ],
                runs: [{ headBranch: `ledger-measurement/${HEAD}/${OTHER}`, status: 'queued' }],
            });

            sweepDeliveredLedgerMeasurementRefs(HEAD, port);

            expect(calls.filter((call) => call.startsWith('delete:'))).toEqual([
                `delete:${OLD_REF}`,
                `delete:${PAIR_REF}`,
            ]);
        });

        it('never sweeps a branch of another head that the listing returned', () => {
            const { port, calls } = refPort({
                refs: [{ ref: `refs/heads/ledger-measurement/${OTHER}/${MAIN}`, sha: MAIN }],
            });

            sweepDeliveredLedgerMeasurementRefs(HEAD, port);

            expect(calls.some((call) => call.startsWith('delete:'))).toBe(false);
        });
    });

    it('completes merged delivery without invoking an authorship extension', () => {
        const sync = vi.fn();
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            mergedPrimaryAfterMerge: { mergeCommit: { oid: 'merge-commit-sha-777' } },
        });
        Object.assign(port, { syncAuthorshipNotes: sync });

        deliverPullRequest(42, port, tracker);

        expect(sync).not.toHaveBeenCalled();
        expect(calls).toContain('merge:42:head');
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('retargets late dependents opened against the delivered branch immediately before squash merge', () => {
        const child = stacked({ number: 43 });
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes })],
            dependents: [child],
            dependentSets: [[], [], [child]],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toEqual(expect.arrayContaining(['merge:42:head', 'retarget:43:main', 'complete:2372']));
        expect(calls).toContain('merge-has-dependents:true');
        const mergeIndex = calls.indexOf('merge:42:head');
        const retargetIndex = calls.indexOf('retarget:43:main');
        const completeIndex = calls.indexOf('complete:2372');
        expect(retargetIndex).toBeGreaterThan(mergeIndex);
        expect(completeIndex).toBeGreaterThan(retargetIndex);
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('records hasDependents=false when delivering a branch with no dependents', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes })],
            dependentSets: [[], []],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('merge-has-dependents:false');
    });

    it('drains multiple batches of late dependents in a loop until none remain before completing issue', () => {
        const child1 = stacked({ number: 43, headRefName: 'feat/child1' });
        const child2 = stacked({ number: 44, headRefName: 'feat/child2' });
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes })],
            pullRequests: [child1, child2],
            dependentSets: [[], [], [child1], [child1], [child2], []],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toEqual(
            expect.arrayContaining(['merge:42:head', 'retarget:43:main', 'retarget:44:main', 'complete:2372'])
        );
        expect(calls).toContain('merge-has-dependents:true');
        const mergeIndex = calls.indexOf('merge:42:head');
        const retarget1Index = calls.indexOf('retarget:43:main');
        const retarget2Index = calls.indexOf('retarget:44:main');
        const completeIndex = calls.indexOf('complete:2372');
        expect(retarget1Index).toBeGreaterThan(mergeIndex);
        expect(retarget2Index).toBeGreaterThan(retarget1Index);
        expect(completeIndex).toBeGreaterThan(retarget2Index);
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('does not repeatedly retarget pre-merge dependents when dependents port returns cached PRs', () => {
        const child = stacked({ number: 43 });
        const closes = relationshipBody('Closes #2372');
        let callCount = 0;
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes })],
            dependents: [child],
        });
        port.dependents = () => {
            callCount += 1;
            if (callCount > 10) {
                throw new Error('infinite loop in retargetAllRemainingDependents');
            }
            return [child];
        };

        deliverPullRequest(42, port, tracker);

        const retargetCalls = calls.filter((c) => c === 'retarget:43:main');
        expect(retargetCalls).toHaveLength(1);
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('does not repeatedly retarget already-retargeted dependents when dependents port returns cached PRs', () => {
        const child = stacked({ number: 43 });
        const closes = relationshipBody('Closes #2372');
        let preMergeReads = 0;
        let loopReads = 0;
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes })],
            pullRequests: [child],
            dependentSets: [[], []],
        });
        port.dependents = () => {
            preMergeReads += 1;
            if (preMergeReads <= 2) {
                return [];
            }
            loopReads += 1;
            if (loopReads > 10) {
                throw new Error('infinite loop in retargetAllRemainingDependents');
            }
            return [child];
        };

        deliverPullRequest(42, port, tracker);

        const retargetCalls = calls.filter((c) => c === 'retarget:43:main');
        expect(retargetCalls).toHaveLength(1);
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('refuses to merge when automatic branch deletion is enabled and a late dependent was opened immediately before squash merge', () => {
        const child = stacked({ number: 43 });
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes })],
            dependents: [child],
            dependentSets: [[], [], [child]],
            deletesMergedBranches: true,
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /automatic merged-branch deletion must be disabled before delivering a stacked PR/
        );
        expect(calls).not.toContain('merge:42:head');
    });

    it.each(['Related #2372', 'None.'])('does not complete an issue for %s', (relationship) => {
        const relatedBody = relationshipBody(relationship);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: relatedBody }), pullRequest({ body: relatedBody })],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
    });

    it('rejects Related-ticket body or target drift before merge', () => {
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: relationshipBody('Closes #2372') }),
                pullRequest({ body: relationshipBody('Closes #2373') }),
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body|closing target.*changed/i);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
    });

    it('rejects body drift even when the canonical closing target is unchanged', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: `${closes}\nChanged note.` })],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
    });

    it('refuses foreign-merged X after open Y wrote a receipt and refuses its merged retry', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const { port, calls, receipts, tracker } = fakePort({
            primary: [
                pullRequest({ body: bodyY }),
                pullRequest({ state: 'MERGED', body: bodyX, mergedByActorNodeId: REVIEWER_BOT_NODE_ID }),
                pullRequest({ state: 'MERGED', body: bodyX, mergedByActorNodeId: REVIEWER_BOT_NODE_ID }),
            ],
            dependentSets: [[]],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/fresh merge was not performed by the author App/);
        expect(receipts.map((receipt) => receipt.body)).toEqual([
            visibleDeliveryReceiptBody(42, 'head', bodyY, 2373, 'successful'),
        ]);
        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /not merged by the author App or orchestrator user/
        );
        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
        expect(calls).not.toContain('merge:42:head');
    });

    it.each([false, true])(
        'accepts an author-App merge during initial UNKNOWN refresh, recoveryWork=%s',
        (recoveryWork) => {
            const body = relationshipBody(recoveryWork ? 'Closes #2372' : 'None.');
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({ body, mergeable: 'UNKNOWN' }),
                    pullRequest({
                        body,
                        state: 'MERGED',
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                ],
                dependentSets: recoveryWork ? [[stacked()], [stacked()]] : [[], []],
                mergeCommitMessages: { [MERGE_COMMIT_OID]: squashMessage(body) },
            });
            deliverPullRequest(42, port, tracker);
            expect(calls.some((call) => call.startsWith('merge:'))).toBe(false);
            if (recoveryWork) {
                expect(calls).toContain('retarget:43:main');
                expect(calls).toContain('complete:2372');
            } else {
                expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
            }
        }
    );

    it.each([
        { initialState: 'OPEN', merger: AUTHOR_BOT_NODE_ID, recoveryWork: false },
        { initialState: 'OPEN', merger: AUTHOR_BOT_NODE_ID, recoveryWork: true },
        { initialState: 'MERGED', merger: AUTHOR_BOT_NODE_ID, recoveryWork: false },
        { initialState: 'MERGED', merger: AUTHOR_BOT_NODE_ID, recoveryWork: true },
        { initialState: 'MERGED', merger: ORCHESTRATOR_USER_NODE_ID, recoveryWork: false },
        { initialState: 'MERGED', merger: ORCHESTRATOR_USER_NODE_ID, recoveryWork: true },
    ])(
        'accepts $merger from initial $initialState, recoveryWork=$recoveryWork',
        ({ initialState, merger, recoveryWork }) => {
            const body = relationshipBody(recoveryWork ? 'Closes #2372' : 'None.');
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({
                        body,
                        state: initialState,
                        mergeable: 'UNKNOWN',
                        mergedByActorNodeId: initialState === 'MERGED' ? merger : null,
                        ...(initialState === 'MERGED' ? { mergeCommit: { oid: MERGE_COMMIT_OID } } : {}),
                    }),
                    pullRequest({
                        body,
                        state: 'MERGED',
                        mergedByActorNodeId: merger,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                ],
                dependentSets: recoveryWork ? [[stacked()], [stacked()]] : [[], []],
                mergeCommitMessages: { [MERGE_COMMIT_OID]: squashMessage(body) },
            });
            deliverPullRequest(42, port, tracker);
            expect(calls.some((call) => call.startsWith('merge:'))).toBe(false);
            if (recoveryWork) {
                expect(calls).toContain('retarget:43:main');
                expect(calls).toContain('complete:2372');
                expect(calls.some((call) => call.startsWith('receipt-authority:write:terminal:'))).toBe(true);
            } else {
                expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
                expect(
                    calls.some(
                        (call) =>
                            call.startsWith('retarget:') ||
                            call.startsWith('complete:') ||
                            call.startsWith('receipt-authority:write:')
                    )
                ).toBe(false);
            }
        }
    );

    it('recovers a stable final author-App merge without re-reviewing or merging again', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
            ],
            dependentSets: [[child], [child]],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'receipts:42')).toHaveLength(5);
        expect(calls.filter((call) => call === 'review:42:head')).toHaveLength(1);
        expect(calls).not.toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
    });

    it.each([
        {
            label: 'head OID drift',
            mergedPrimaryAfterMerge: { headRefOid: 'moved-head' },
            error: /headRefOid changed during delivery/,
        },
        {
            label: 'base branch drift',
            mergedPrimaryAfterMerge: { baseRefName: 'release/1.0' },
            error: /targets release\/1.0, not main|baseRefName changed during delivery/,
        },
        {
            label: 'body drift',
            mergedPrimaryAfterMerge: { body: `${relationshipBody('Closes #2372')}\nChanged note.` },
            error: /body changed during delivery/,
        },
        {
            label: 'closing target drift',
            mergedPrimaryAfterMerge: {
                body: relationshipBody('Closes #9999'),
            },
            authorizedBody: relationshipBody('Related #2372'),
            error: /body changed during delivery/,
        },
    ])(
        'detects post-merge $label before retarget or tracker completion',
        ({ mergedPrimaryAfterMerge, authorizedBody, error }) => {
            const bodyUnderReview = authorizedBody ?? relationshipBody('Closes #2372');
            const { port, calls, tracker } = fakePort({
                primary: [pullRequest({ body: bodyUnderReview }), pullRequest({ body: bodyUnderReview })],
                mergedPrimaryAfterMerge,
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(error);
            expect(calls).toContain('merge:42:head');
            expect(calls).not.toContain('retarget:43:main');
            expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
        }
    );

    it('detects post-merge headRefName drift before retarget or tracker completion when all other validated inputs stay stable', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            mergedPrimaryAfterMerge: {
                headRefName: 'feat/rewritten-head',
            },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/headRefName changed during delivery/);
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('retarget:43:main');
        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
    });

    it('refuses to merge when the reviewed title drifts before the final open snapshot', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes, title: 'feat(delivery): renamed gate' }),
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/title changed during delivery/i);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it('merges with the stability-checked pull-request title in the default squash shape', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes, title: 'feat(delivery): retitled in UI' }),
                pullRequest({ body: closes, title: 'feat(delivery): retitled in UI' }),
            ],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('merge-title:feat(delivery): retitled in UI (#42)');
    });

    it.each([
        ['fix(delivery): closes #999', '"closes #999"'],
        ['fix(delivery): Fixes #1', '"Fixes #1"'],
    ])(
        'refuses the title %j, which would close an issue from the squash commit, before any remote write',
        (title, phrase) => {
            const closes = relationshipBody('Closes #2372');
            const { port, calls, tracker } = fakePort({
                primary: [pullRequest({ body: closes, title }), pullRequest({ body: closes, title })],
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                `PR #42 title carries an issue-closing reference (${phrase})`
            );
            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(calls.some((call) => call.startsWith('merge-title:'))).toBe(false);
            expect(calls.filter((call) => call.startsWith('receipt-authority:write'))).toHaveLength(0);
        }
    );

    it('refuses to merge a title retitled with a closing reference before the final open snapshot', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes, title: 'fix(delivery): tighten the gate' }),
                pullRequest({ body: closes, title: 'fix(delivery): closes #999' }),
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow('PR #42 title changed during delivery');
        expect(calls).not.toContain('merge:42:head');
        expect(calls.some((call) => call.startsWith('merge-title:'))).toBe(false);
    });

    it('pins the squash commit message to the validated final body rather than letting GitHub read it live', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain(`merge-message:${closes}`);
    });

    it('fails closed when an UNKNOWN initial refresh becomes a merged author-App head with no persisted receipt authority', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const seededReceipt: DeliveryReceiptComment = {
            id: 'IC_seeded_x',
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00.000Z',
            updatedAt: '2026-08-21T00:00:00.000Z',
        };
        const { port, calls, tracker, receipts } = fakePort({
            primary: [
                pullRequest({ mergeable: 'UNKNOWN', body: closes }),
                pullRequest({
                    state: 'MERGED',
                    mergeable: 'UNKNOWN',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[child]],
            receipts: [seededReceipt],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call === 'review:42:head')).toHaveLength(0);
        expect(calls.filter((call) => call === 'receipts:42')).toHaveLength(1);
        expect(calls).toContain('receipt-proof:42:1:IC_seeded_x');
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_seeded_x');
        expect(calls).not.toContain('merge:42:head');
        expect(calls).not.toContain('retarget:43:main');
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_seeded_x');
        expect(calls).not.toContain('PR #42 was already merged; repaired 1 remaining dependent(s)');
        expect(receipts.map((receipt) => receipt.body)).toEqual([deliveryReceiptBody(42, 'head', closes, 2372)]);
    });

    it('recovers a final UNKNOWN refresh that becomes a merged author-App head without re-reviewing', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ mergeable: 'UNKNOWN', body: closes }),
                pullRequest({
                    state: 'MERGED',
                    mergeable: 'UNKNOWN',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[child], [child]],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'review:42:head')).toHaveLength(1);
        expect(calls.filter((call) => call === 'receipts:42')).toHaveLength(5);
        expect(calls).not.toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('PR #42 became merged during delivery; repaired 1 dependent(s)');
    });

    it('accepts a raced author-App merge before recovery effects', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
            ],
            dependentSets: [[child], [child]],
        });
        deliverPullRequest(42, port, tracker);
        expect(calls).not.toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
    });

    it.each([REVIEWER_BOT_NODE_ID, ORCHESTRATOR_USER_NODE_ID])(
        'refuses a raced %s merge before recovery effects',
        (actor) => {
            const closes = relationshipBody('Closes #2372');
            const child = stacked();
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({ body: closes }),
                    pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: actor }),
                ],
                dependentSets: [[child], [child]],
            });
            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                'fresh merge was not performed by the author App'
            );
            expect(
                calls.some(
                    (call) =>
                        call.startsWith('retarget:') ||
                        call.startsWith('complete:') ||
                        call.startsWith('receipt-authority:write:terminal:') ||
                        call.startsWith('receipt-authority:write:merge-authorized:')
                )
            ).toBe(false);
        }
    );

    it('fails closed when the final refresh is already merged on a different closing target than the armed receipt', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closesX }),
                pullRequest({
                    state: 'MERGED',
                    body: closesY,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /body changed during delivery|closing target changed during delivery/i
        );
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it('fails closed when the final merged refresh only has a stale exact receipt listing and proof says a newer receipt exists', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
        });
        let proofReads = 0;
        port.deliveryReceiptProof = (number) => {
            proofReads += 1;
            const proof =
                proofReads <= 2
                    ? deliveryReceiptProofForIds(['IC_delivery_42_1'])
                    : deliveryReceiptProofForIds(['IC_delivery_42_1', 'IC_hidden_newer']);
            calls.push(`receipt-proof:${number}:${proof.totalCount}:${proof.latestCommentId ?? 'none'}`);
            return proof;
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('retarget:43:main');
    });

    it.each([
        { merger: 'automatic', actorNodeId: 'MDQ6QXBwOTk5OTk5' },
        { merger: 'unknown', actorNodeId: null },
    ])('refuses $merger merger authority before receipt recovery', ({ actorNodeId }) => {
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', mergedByActorNodeId: actorNodeId })],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /not merged by the author App or orchestrator user/
        );
        expect(calls).not.toContain('receipts:42');
        expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
    });

    it('appends a new X receipt after newer Y, then fails closed on merged body drift before recovery can reuse it', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [
                pullRequest({ body: bodyX }),
                pullRequest({ body: bodyX }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: bodyX }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[], []],
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00.000Z'),
                receipt('IC_historical_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(1);
        expect(receipts.map((entry) => entry.body)).toEqual([
            deliveryReceiptBody(42, 'head', bodyX, 2372),
            deliveryReceiptBody(42, 'head', bodyY, 2373),
            visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
        ]);
        expect(calls.indexOf('receipt-authority:write:prepared:IC_delivery_42_3')).toBeLessThan(
            calls.indexOf('receipt-authority:write:merge-authorized:IC_delivery_42_3')
        );
        expect(calls.indexOf('receipt-authority:write:merge-authorized:IC_delivery_42_3')).toBeLessThan(
            calls.indexOf('complete:2372')
        );

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);
        expect(calls).toContain('receipt-authority:read:merge-authorized:IC_delivery_42_3');
        expect(calls.filter((call) => call === 'receipt-authority:write:terminal:IC_delivery_42_3')).toHaveLength(0);
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('fails closed after clearing the persisted authority even when a newer exact X still survives behind older public Y after merge', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: visibleDeliveryReceiptBody(42, 'head', body, closingIssue, 'successful'),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: bodyX }),
                pullRequest({ body: bodyX }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: bodyX }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[], []],
            receipts: [
                receipt('IC_visible_x', bodyX, 2372, '2026-08-21T00:00:00.000Z'),
                receipt('IC_visible_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_visible_x', 'IC_visible_y', 'IC_delivery_42_3']);
        expect(receipts.map(({ body }) => body)).toEqual([
            visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
            visibleDeliveryReceiptBody(42, 'head', bodyY, 2373, 'successful'),
            visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
        ]);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'merge-authorized',
            receiptId: 'IC_delivery_42_3',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', bodyX, 2372),
        });
        expect(calls).toContain('complete:2372');
        expect(calls).not.toContain('complete:2373');

        port.clearDeliveryReceiptAuthority(42);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).not.toContain('complete:2373');
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(
            calls.filter((call) => call === 'receipt-authority:write:merge-authorized:IC_delivery_42_3')
        ).toHaveLength(1);
        expect(calls.filter((call) => call === 'receipt-authority:write:terminal:IC_delivery_42_3')).toHaveLength(0);
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('fails closed after clearing the persisted authority even when a canonical v2 remains newer than a trailing same-key legacy v1 after merge', () => {
        const closes = relationshipBody('Closes #2372');
        const currentVisible = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, receipts, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[], []],
            receipts: [
                {
                    id: 'IC_visible_v2',
                    body: currentVisible,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00.000Z',
                    updatedAt: '2026-08-21T00:00:00.000Z',
                },
                {
                    id: 'IC_trailing_v1',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01.000Z',
                    updatedAt: '2026-08-21T00:00:01.000Z',
                },
            ],
        });
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_visible_v2', 'IC_trailing_v1', 'IC_delivery_42_3']);
        expect(receipts.map(({ body }) => body)).toEqual([
            currentVisible,
            deliveryReceiptBody(42, 'head', closes, 2372),
            currentVisible,
        ]);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'merge-authorized',
            receiptId: 'IC_delivery_42_3',
            receiptBody: currentVisible,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        port.clearDeliveryReceiptAuthority(42);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(
            calls.filter((call) => call === 'receipt-authority:write:merge-authorized:IC_delivery_42_3')
        ).toHaveLength(1);
        expect(calls.filter((call) => call === 'receipt-authority:write:terminal:IC_delivery_42_3')).toHaveLength(0);
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('stops merged recovery on post-merge body drift before stale receipt lineage can matter', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [
                pullRequest({ body: bodyX }),
                pullRequest({ body: bodyX }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: bodyX }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[], [], []],
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00.000Z'),
                receipt('IC_hidden_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };
        let staleMergedRecovery = false;
        let staleMergedRecoveryReadCount = 0;
        const originalDeliveryReceipts = port.deliveryReceipts;
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            if (staleMergedRecovery) {
                staleMergedRecoveryReadCount += 1;
            }
            if (staleMergedRecovery && staleMergedRecoveryReadCount <= 5) {
                return structuredClone(receipts.slice(0, 2));
            }
            return originalDeliveryReceipts(number);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);

        staleMergedRecovery = true;
        staleMergedRecoveryReadCount = 0;
        const receiptReadsBeforeRecovery = calls.filter((call) => call === 'receipts:42').length;
        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'receipts:42')).toHaveLength(receiptReadsBeforeRecovery);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);

        staleMergedRecovery = false;
        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('fails closed when legacy merged recovery sees the same stale X prefix twice while actual history is X then Y', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00.000Z'),
                receipt('IC_hidden_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            return structuredClone(receipts.slice(0, 1));
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /delivery receipt authority cannot be proven|delivery receipt changed during recovery/i
        );
        expect(calls).not.toContain('retarget:43:main');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_historical_x');
    });

    it('fails closed when legacy merged recovery reads disagree from stale Y back to X with no persisted authority', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00.000Z'),
                receipt('IC_hidden_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        let readCount = 0;
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            readCount += 1;
            return structuredClone(readCount === 1 ? receipts.slice(0, 2) : receipts.slice(0, 1));
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('retarget:43:main');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:terminal:'))).toHaveLength(0);
    });

    it('fails closed when duplicate legacy v1 receipts remain after merge with no persisted authority anchor', () => {
        const closes = relationshipBody('Closes #2372');
        const duplicate = (id: string, createdAt: string): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [duplicate('IC_v1_a', '2026-08-21T00:00:00Z'), duplicate('IC_v1_b', '2026-08-21T00:00:01Z')],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_v1_b' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:merge-authorized:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:terminal:'))).toHaveLength(0);
    });

    it('fails closed when compatible legacy v1 then visible v2 receipts remain after merge with no persisted authority anchor', () => {
        const closes = relationshipBody('Closes #2372');
        const legacyReceipt = {
            id: 'IC_v1_legacy',
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const visibleReceipt = {
            id: 'IC_v2_visible',
            body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:01Z',
            updatedAt: '2026-08-21T00:00:01Z',
        };
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [legacyReceipt, visibleReceipt],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_v2_visible' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:merge-authorized:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:terminal:'))).toHaveLength(0);
    });

    it('fails closed when merged legacy recovery sees two complete raw v1 keys with no persisted authority anchor', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00Z'),
                receipt('IC_historical_y', bodyY, 2373, '2026-08-21T00:00:01Z'),
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_historical_y' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:merge-authorized:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:terminal:'))).toHaveLength(0);
    });

    it('fails closed when a merged head shows one visible receipt but no persisted authority anchors it against deleted newer comments', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID })],
            dependentSets: [[]],
            receipts: [
                {
                    id: 'IC_v2_only',
                    body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_v2_only' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).toContain('receipt-proof:42:1:IC_v2_only');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('fails closed when comments once held A then B but merged recovery can only see surviving A with no persisted authority', () => {
        const closesA = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [
                {
                    id: 'IC_historical_a',
                    body: deliveryReceiptBody(42, 'head', closesA, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_historical_a' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /delivery receipt authority cannot be proven|delivery receipt changed during recovery/i
        );
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:merge-authorized:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:terminal:'))).toHaveLength(0);
    });

    it('recovers the exact legacy persisted receipt id instead of switching to a newer different-key receipt', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: bodyX })],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'legacy', receiptId: 'IC_legacy_a' },
            receipts: [
                receipt('IC_legacy_a', bodyX, 2372, '2026-08-21T00:00:00Z'),
                receipt('IC_legacy_b', bodyY, 2373, '2026-08-21T00:00:01Z'),
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_legacy_b' },
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('complete:2372');
        expect(calls).not.toContain('complete:2373');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_legacy_a');
        expect(calls).toContain('receipt-authority:write:terminal:IC_legacy_a');
    });

    it('persists merged-snapshot validation when legacy recovery promotes to merge-authorized, then resumes after a dependent-repair crash', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[child], [child], []],
            persistedReceiptAuthority: { phase: 'legacy', receiptId: 'IC_legacy_a' },
            receipts: [
                {
                    id: 'IC_legacy_a',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_legacy_a' },
        });
        let dependentsReadCount = 0;
        const originalDependents = port.dependents;
        port.dependents = (baseBranch) => {
            dependentsReadCount += 1;
            if (dependentsReadCount === 1) {
                throw new Error('dependent listing unavailable');
            }
            return originalDependents(baseBranch);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/dependent listing unavailable/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'merge-authorized',
            receiptId: 'IC_legacy_a',
            receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('receipt-authority:read:merge-authorized:IC_legacy_a');
        expect(calls).toContain('receipt-authority:write:terminal:IC_legacy_a');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_legacy_a',
            receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('fails closed when the exact legacy persisted receipt id points at a different closing issue than the merged pull request body', () => {
        const oldBody = relationshipBody('Closes #2372');
        const mergedBody = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: mergedBody })],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'legacy', receiptId: 'IC_legacy_a' },
            receipts: [
                receipt('IC_legacy_a', oldBody, 2372, '2026-08-21T00:00:00Z'),
                receipt('IC_legacy_b', mergedBody, 2373, '2026-08-21T00:00:01Z'),
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_legacy_b' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt changed during recovery/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:merge-authorized:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:terminal:'))).toHaveLength(0);
    });

    it('fails closed when the exact legacy persisted receipt id is missing from a later complete stable read', () => {
        const closes = relationshipBody('Closes #2372');
        const receipt = (id: string): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: closes })],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'legacy', receiptId: 'IC_legacy_a' },
            receipts: [receipt('IC_legacy_a')],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_legacy_a' },
        });
        let readCount = 0;
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            readCount += 1;
            return structuredClone(readCount === 1 ? [receipt('IC_legacy_a')] : [receipt('IC_legacy_b')]);
        };
        port.deliveryReceiptProof = (number) => {
            const latestCommentId = readCount === 1 ? 'IC_legacy_a' : 'IC_legacy_b';
            calls.push(`receipt-proof:${number}:1:${latestCommentId}`);
            return deliveryReceiptProofForIds([latestCommentId]);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt changed during recovery/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
    });

    it('fails closed when a proven merged lineage contains an edited author-App comment whose receipt marker was erased', () => {
        const closes = relationshipBody('Closes #2372');
        const validReceipt = {
            id: 'IC_valid_receipt',
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const editedErasedReceipt = {
            id: 'IC_edited_erased_receipt',
            body: 'ordinary follow-up text after an edit',
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:01Z',
            updatedAt: '2026-08-21T00:00:02Z',
        };
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            receipts: [validReceipt, editedErasedReceipt],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_edited_erased_receipt' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('receipt-authority:write:'))).toHaveLength(0);
    });

    it('publishes a fresh X when two pre-merge stale listings both hide newer Y, then fails closed on merged body drift', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [
                pullRequest({ body: bodyX }),
                pullRequest({ body: bodyX }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: bodyX }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[], []],
            receipts: [
                {
                    id: 'IC_historical_x',
                    body: visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00.000Z',
                    updatedAt: '2026-08-21T00:00:00.000Z',
                },
                receipt('IC_hidden_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        let receiptReadCount = 0;
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            receiptReadCount += 1;
            if (receiptReadCount <= 2) {
                return structuredClone(receipts.slice(0, 1));
            }
            return structuredClone(receipts);
        };
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(1);
        expect(receipts.map((entry) => entry.body)).toEqual([
            visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
            deliveryReceiptBody(42, 'head', bodyY, 2373),
            visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
        ]);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('re-runs prepared merged validation and keeps rejecting body drift after merge succeeded', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: bodyX }),
                pullRequest({ body: bodyX }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: bodyY }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: bodyY }),
            ],
            dependentSets: [[], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(0);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(0);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);
    });

    it('persists merge-authorized recovery before a final-refresh merged dependent read fails, then resumes from that authority', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
            ],
            dependentSets: [[child], [child], []],
        });
        let dependentsReadCount = 0;
        const originalDependents = port.dependents;
        port.dependents = (baseBranch) => {
            dependentsReadCount += 1;
            if (dependentsReadCount === 2) {
                throw new Error('dependent listing unavailable');
            }
            return originalDependents(baseBranch);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/dependent listing unavailable/i);
        expect(calls).toContain('receipt-authority:write:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(0);

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:merge-authorized:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'receipt-authority:write:terminal:IC_delivery_42_1')).toHaveLength(1);
        expect(calls).toContain('PR #42 was already merged; repaired 1 remaining dependent(s)');
    });

    it.each([
        {
            label: 'head branch',
            mergedPrimaryAfterRecovery: { headRefName: 'feat/rewritten-head' },
            error: /headRefName changed during delivery/,
        },
        {
            label: 'base branch',
            mergedPrimaryAfterRecovery: { baseRefName: 'release/1.0' },
            error: /targets release\/1.0, not main|baseRefName changed during delivery/,
        },
        {
            label: 'body and closing target',
            mergedPrimaryAfterRecovery: { body: `${relationshipBody('Closes #9999')}\nChanged note.` },
            error: /body changed during delivery/,
        },
    ])(
        'persists merge-authorized post-merge validation and refuses already-merged recovery when the $label drifts after a crash',
        ({ mergedPrimaryAfterRecovery, error }) => {
            const closes = relationshipBody('Closes #2372');
            const child = stacked();
            const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
                primary: [
                    pullRequest({ body: closes }),
                    pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        ...mergedPrimaryAfterRecovery,
                    }),
                ],
                dependentSets: [[child], [child], []],
            });
            let dependentsReadCount = 0;
            const originalDependents = port.dependents;
            port.dependents = (baseBranch) => {
                dependentsReadCount += 1;
                if (dependentsReadCount === 2) {
                    throw new Error('dependent listing unavailable');
                }
                return originalDependents(baseBranch);
            };

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(/dependent listing unavailable/i);
            expect(persistedReceiptAuthority()).toEqual({
                phase: 'merge-authorized',
                receiptId: 'IC_delivery_42_1',
                receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            });
            expect(calls.filter((call) => call === 'retarget:43:main')).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(error);
            expect(calls.filter((call) => call === 'retarget:43:main')).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
            expect(calls).not.toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        }
    );

    it('persists terminal post-merge validation and refuses already-merged headRefName drift before any effect', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const receiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    headRefName: 'feat/rewritten-head',
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[child]],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_terminal_validated',
                receiptBody,
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_terminal_validated',
                    body: receiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_terminal_validated' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/headRefName changed during delivery/);
        expect(calls).not.toContain('retarget:43:main');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_terminal_validated',
            receiptBody,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('persists merged prepared authority before a transient receipt read failure, then recovers on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
            ],
            dependentSets: [[], []],
        });
        let receiptReads = 0;
        const originalDeliveryReceipts = port.deliveryReceipts;
        port.deliveryReceipts = (number) => {
            receiptReads += 1;
            if (receiptReads === 4) {
                throw new Error('transient receipt read failure');
            }
            return originalDeliveryReceipts(number);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/transient receipt read failure/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(0);

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
    });

    it('re-arms to the current open receipt on a stale retry and then refuses merged recovery if the merged body reverts', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const receiptBodyX = visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful');
        const receiptBodyY = visibleDeliveryReceiptBody(42, 'head', closesY, 2373, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closesY }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closesX }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closesX }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_frozen_x',
                receiptBody: receiptBodyX,
                postMergeValidation: persistedPostMergeValidation('head', closesX, 2372),
            },
            receipts: [
                {
                    id: 'IC_frozen_x',
                    body: receiptBodyX,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_stale_y',
                    body: visibleDeliveryReceiptBody(42, 'head', closesY, 2373, 'successful'),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_stale_y' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls).not.toContain('add-receipt:42');
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_stale_y',
            receiptBody: receiptBodyY,
            postMergeValidation: persistedPostMergeValidation('head', closesY, 2373),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls).toContain('receipt-authority:write:released:IC_frozen_x');
        expect(calls).toContain('receipt-authority:write:prepared:IC_stale_y');
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_frozen_x');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_frozen_x');
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_stale_y');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_stale_y');
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('complete:2373');
    });

    it('recovers from a late-merged merge-authorized write failure using prepared post-merge validation', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
            ],
            dependentSets: [[child], [child], []],
        });
        const originalWriteDeliveryReceiptAuthority = port.writeDeliveryReceiptAuthority;
        let failMergeAuthorizedWrite = true;
        port.writeDeliveryReceiptAuthority = (number, authority) => {
            if (authority.phase === 'merge-authorized' && failMergeAuthorizedWrite) {
                failMergeAuthorizedWrite = false;
                throw new Error('authority persistence unavailable');
            }
            originalWriteDeliveryReceiptAuthority(number, authority);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/authority persistence unavailable/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).toContain('receipt-authority:write:prepared:IC_delivery_42_1');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).not.toContain('retarget:43:main');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).toContain('PR #42 was already merged; repaired 1 remaining dependent(s)');
    });

    it('restores the authority when the fetch for a moved main fails, then reuses the receipt on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [],
            steadyPrimary: pullRequest({ body: closes }),
            dependentSets: [[child]],
        });
        const movedMain = 'c'.repeat(40);
        port.liveDeliveryTarget = () => ({
            head: 'head',
            main: persistedReceiptAuthority() === undefined ? MEASURED_MAIN : movedMain,
        });
        port.lintLedgerCrossing = (pair) => ({ main: pair.main, mergeBase: pair.main, paths: [] });
        const originalFetch = port.fetch;
        let interrupted = false;
        port.fetch = (number) => {
            originalFetch(number);
            if (!interrupted && persistedReceiptAuthority()?.phase === 'prepared') {
                interrupted = true;
                throw new Error('final fetch interrupted');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/final fetch interrupted/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });
        expect(calls).toContain('receipt-authority:write:prepared:IC_delivery_42_1');
        expect(calls).not.toContain('merge:42:head');
        expect(calls).not.toContain('retarget:43:main');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
    });

    it('retains a failed open final-refresh validation until remote evidence proves its mutation absent', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closesX }),
                pullRequest({ body: closesY }),
                pullRequest({ body: closesY }),
                pullRequest({ body: closesY }),
            ],
            dependentSets: [[], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/closing target changed during delivery/i);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(1);
        expect(calls).toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesY, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closesY, 2373),
        });
    });

    it('disarms a failed merge attempt that left the PR open so a later body-drift retry can deliver the current receipt', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX }),
                pullRequest({ body: closesY }),
                pullRequest({ body: closesY }),
            ],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        let failMergeOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (failMergeOnce) {
                failMergeOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: merge unavailable');
            }
            originalMerge(number, pair, hasDependents);
        };
        let knownAbsent = 0;

        expect(() =>
            deliverPullRequest(42, port, tracker, () => {
                knownAbsent += 1;
            })
        ).toThrow(/was not merged: merge unavailable/i);
        expect(knownAbsent).toBe(0);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(1);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
        });
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('complete:2373');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(calls.filter((call) => call === 'merge:42:head')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesY, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closesY, 2373),
        });
    });

    it('disarms a proven merge rejection after head drift leaves the PR open, so the new head can deliver on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'rewritten-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: head SHA changed');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: head SHA changed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('disarms a merge rejection when the follow-up refresh observes a corrected OPEN head before drift aborts the read, then lets that head deliver on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'rewritten-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ headRefOid: nextHead, body: closes, mergeable: 'MERGEABLE' }),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: head SHA changed');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: head SHA changed/i);
        expect(calls).toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual(['merge:42:head', `merge:42:${nextHead}`]);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('disarms a proven merge rejection after the PR closes unmerged, then lets a reopened new head deliver on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ state: 'CLOSED', headRefOid: 'head', body: closes }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: closed without merge');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: closed without merge/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('disarms a definitive CLOSED unmerged rejection before an UNKNOWN refresh can reopen on a new head', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ state: 'CLOSED', headRefOid: 'head', body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: closed without merge');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: closed without merge/i);
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('restores the pre-final-fetch prepared authority when the final fetch resolves to OPEN CONFLICTING, then lets a corrected head deliver on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'corrected-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ headRefOid: 'head', body: closes, mergeable: 'CONFLICTING' }),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/conflicting changes/i);
        expect(calls).not.toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('releases retained authority when an OPEN UNKNOWN retry resolves to CLOSED before validation, then lets a reopened head and body deliver', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ body: closesX, mergeable: 'UNKNOWN' }),
                pullRequest({ state: 'CLOSED', headRefOid: nextHead, body: closesY, mergeable: 'UNKNOWN' }),
                pullRequest({ headRefOid: nextHead, body: closesY }),
                pullRequest({ headRefOid: nextHead, body: closesY }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closesX, 2372),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closesY, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closesY, 2373),
        });
    });

    it('releases legacy authority after a definitive CLOSED result, then refuses merged recovery until a later OPEN delivery re-arms it', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ state: 'CLOSED', headRefOid: 'head', body: closes }),
                pullRequest({ state: 'MERGED', headRefOid: nextHead, body: closes }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
            persistedReceiptAuthority: { phase: 'legacy', receiptId: 'IC_legacy_v1' },
            receipts: [
                {
                    id: 'IC_legacy_v1',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_legacy_v1',
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(0);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_legacy_v1']);

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_legacy_v1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('fails closed when merged recovery only has a trailing same-key legacy v1 comment after the persisted authority is gone', () => {
        const closes = relationshipBody('Closes #2372');
        const currentVisible = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            receipts: [
                {
                    id: 'IC_visible_v2',
                    body: currentVisible,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00.000Z',
                    updatedAt: '2026-08-21T00:00:00.000Z',
                },
                {
                    id: 'IC_trailing_v1',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01.000Z',
                    updatedAt: '2026-08-21T00:00:01.000Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_trailing_v1' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).toContain('receipt-proof:42:2:IC_trailing_v1');
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_trailing_v1');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_trailing_v1');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls).not.toContain('add-receipt:42');
    });

    it('restores the pre-final-fetch prepared authority when an UNKNOWN refresh discovers a corrected OPEN MERGEABLE head, then lets that head deliver on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'corrected-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ headRefOid: nextHead, body: closes, mergeable: 'MERGEABLE' }),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/headRefOid changed during delivery/);
        expect(calls).not.toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual([`merge:42:${nextHead}`]);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('retains the final-fetch armed authority when an UNKNOWN refresh becomes unreadable before it can disprove a merge, then recovers on merged retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes }),
                pullRequest({ headRefOid: 'head', body: closes, mergeable: 'UNKNOWN' }),
                new Error('PR #42 final refresh became unreadable'),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
            ],
            dependentSets: [[], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/final refresh became unreadable/);
        expect(calls).not.toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1']);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it.each([
        {
            label: 'head drift',
            retryHead: 'next-head',
            retryBody: relationshipBody('Closes #2372'),
            retryMergeStateStatus: 'CLEAN',
            expectedIssue: 2372,
            expectedCiState: 'successful',
        },
        {
            label: 'body drift',
            retryHead: 'head',
            retryBody: relationshipBody('Closes #2373'),
            retryMergeStateStatus: 'CLEAN',
            expectedIssue: 2373,
            expectedCiState: 'successful',
        },
        {
            label: 'CI drift',
            retryHead: 'head',
            retryBody: relationshipBody('Closes #2372'),
            retryMergeStateStatus: 'UNSTABLE',
            expectedIssue: 2372,
            expectedCiState: 'unstable',
        },
    ] satisfies Array<{
        label: string;
        retryHead: string;
        retryBody: string;
        retryMergeStateStatus: 'CLEAN' | 'UNSTABLE';
        expectedIssue: number;
        expectedCiState: 'successful' | 'unstable';
    }>)(
        'restores the pre-final-fetch prepared authority when the final fetch throws before any snapshot, so a later $label retry can deliver',
        ({ retryHead, retryBody, retryMergeStateStatus, expectedIssue, expectedCiState }) => {
            const closes = relationshipBody('Closes #2372');
            const retryHeadCheckRuns =
                retryMergeStateStatus === 'UNSTABLE'
                    ? supersededRunCheckRuns()
                    : ([checkRun()] satisfies HeadCheckRun[]);
            const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
                primary: [
                    pullRequest({ headRefOid: 'head', body: closes, mergeStateStatus: 'CLEAN' }),
                    new Error('PR #42 final fetch failed before any snapshot'),
                    pullRequest({ headRefOid: retryHead, body: retryBody, mergeStateStatus: retryMergeStateStatus }),
                    pullRequest({ headRefOid: retryHead, body: retryBody, mergeStateStatus: retryMergeStateStatus }),
                    pullRequest({ headRefOid: retryHead, body: retryBody, mergeStateStatus: retryMergeStateStatus }),
                ],
                dependentSets: [[], []],
                headCheckRunReads:
                    retryMergeStateStatus === 'UNSTABLE'
                        ? [[checkRun()], retryHeadCheckRuns, retryHeadCheckRuns]
                        : undefined,
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(/final fetch failed before any snapshot/i);
            expect(calls).not.toContain('merge:42:head');
            expect(persistedReceiptAuthority()).toEqual({
                phase: 'prepared',
                receiptId: 'IC_delivery_42_1',
                receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            });

            deliverPullRequest(42, port, tracker);

            expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
            expect(calls).toContain(`merge:42:${retryHead}`);
            expect(calls).toContain(`complete:${expectedIssue}`);
            expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
            expect(persistedReceiptAuthority()).toEqual({
                phase: 'terminal',
                receiptId: 'IC_delivery_42_2',
                receiptBody: visibleDeliveryReceiptBody(42, retryHead, retryBody, expectedIssue, expectedCiState),
                postMergeValidation: persistedPostMergeValidation(retryHead, retryBody, expectedIssue),
            });
        }
    );

    it('retains the final-fetch armed authority when fetch succeeds but the final snapshot read fails before any observation, then recovers on merged retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ headRefOid: 'head', body: closes, mergeStateStatus: 'CLEAN' }),
                new Error('PR #42 final snapshot read failed'),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
            ],
            dependentSets: [[], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/final snapshot read failed/i);
        expect(calls).not.toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1']);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('retargets the dependent and completes the issue on a merged retry after a run stops while armed', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                new Error('PR #42 final snapshot read failed'),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
                pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID }),
            ],
            dependentSets: [[child], [child], []],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/final snapshot read failed/);
        expect(persistedReceiptAuthority()).toMatchObject({
            phase: 'prepared',
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).not.toContain('retarget:43:main');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).not.toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('retains the armed receipt authority after an OPEN UNKNOWN merge-rejection refresh resolves to an unrecognized state, then recovers on merged retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ state: 'UNRECOGNIZED', body: closes, mergeable: 'MERGEABLE' }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], []],
        });
        let rejectOnce = true;
        port.merge = (number, pair) => {
            calls.push(`merge:${number}:${pair.head}`);
            if (rejectOnce) {
                rejectOnce = false;
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('receipt-authority:clear:prepared:IC_delivery_42_1');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('retains the armed receipt authority after an OPEN UNKNOWN merge-rejection follow-up becomes unreadable, then recovers on merged retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], []],
        });
        let rejectOnce = true;
        port.merge = (number, pair) => {
            calls.push(`merge:${number}:${pair.head}`);
            if (rejectOnce) {
                rejectOnce = false;
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('receipt-authority:clear:prepared:IC_delivery_42_1');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('retains the armed receipt authority after a merge rejection when every recovery read stays OPEN UNKNOWN, then recovers on merged retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], []],
        });
        let rejectOnce = true;
        port.merge = (number, pair) => {
            calls.push(`merge:${number}:${pair.head}`);
            if (rejectOnce) {
                rejectOnce = false;
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('receipt-authority:clear:prepared:IC_delivery_42_1');
        expect(calls).not.toContain('receipt-authority:write:released:IC_delivery_42_1');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('restores the pre-armed authority after a merge rejection when recovery proves OPEN CONFLICTING, then lets a corrected head deliver', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'corrected-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ body: closes, mergeable: 'CONFLICTING' }),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(calls).toContain('receipt-authority:write:prepared:IC_delivery_42_1');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual(['merge:42:head', `merge:42:${nextHead}`]);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('retains the armed receipt authority after an ambiguous merge error even when one follow-up read still looks open, then recovers on merged retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: closes,
                }),
            ],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        const originalPullRequest = port.pullRequest;
        let failMergeOnce = true;
        let staleOpenRead = true;
        port.merge = (number, pair, hasDependents) => {
            originalMerge(number, pair, hasDependents);
            if (failMergeOnce) {
                failMergeOnce = false;
                throw new Error('merge response lost');
            }
        };
        port.pullRequest = (number) => {
            if (staleOpenRead) {
                staleOpenRead = false;
                return pullRequest({ body: closes });
            }
            return originalPullRequest(number);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/merge response lost/i);
        expect(calls).toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).toContain('complete:2372');
    });

    it('releases retained ambiguous merge authority when a later retry stays OPEN on a new head, then lets that head deliver', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'rewritten-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ headRefOid: nextHead, body: closes }),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('receipt-authority:write:released:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual(['merge:42:head', `merge:42:${nextHead}`]);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('fails closed when stale ambiguous authority changes before an OPEN new-head retry can release it', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'rewritten-head';
        const hostileHead = 'hostile-head';
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);

        const hostileAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_hostile',
            receiptBody: visibleDeliveryReceiptBody(42, hostileHead, closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: hostileHead,
                headRefName: 'feat/hostile',
                baseRefName: 'main',
                title: 'feat(delivery): add gate',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        receipts.push({
            id: 'IC_hostile',
            body: visibleDeliveryReceiptBody(42, hostileHead, closes, 2372, 'successful'),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:01Z',
            updatedAt: '2026-08-21T00:00:01Z',
        });
        let currentAuthority = persistedReceiptAuthority();
        let swapAfterRead = true;
        port.readDeliveryReceiptAuthority = () => {
            calls.push(`receipt-authority:read:${authorityTrace(currentAuthority)}`);
            const observed = currentAuthority;
            if (swapAfterRead && observed?.phase === 'prepared' && observed.receiptId === 'IC_delivery_42_1') {
                swapAfterRead = false;
                currentAuthority = hostileAuthority;
            }
            return observed;
        };
        port.writeDeliveryReceiptAuthority = (number, authority, expectedCurrent) => {
            if (expectedCurrent !== undefined && !sameReceiptAuthorityExpectation(currentAuthority, expectedCurrent)) {
                throw new Error(`PR #${number} delivery receipt authority could not be stored`);
            }
            calls.push(`receipt-authority:write:${authorityTrace(authority)}`);
            currentAuthority = authority;
        };
        port.clearDeliveryReceiptAuthority = (number, expectedCurrent) => {
            if (expectedCurrent !== undefined && !sameReceiptAuthorityExpectation(currentAuthority, expectedCurrent)) {
                throw new Error(`PR #${number} delivery receipt authority could not be cleared`);
            }
            calls.push(`receipt-authority:clear:${authorityTrace(currentAuthority)}`);
            currentAuthority = undefined;
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority could not be stored/i);
        expect(calls).not.toContain('receipt-authority:write:released:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === `merge:42:${nextHead}`)).toHaveLength(0);
        expect(currentAuthority).toEqual(hostileAuthority);
    });

    it('reuses retained ambiguous merge authority when a later definitive OPEN retry keeps the same immutable delivery inputs', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).not.toContain('receipt-authority:write:released:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual(['merge:42:head', 'merge:42:head']);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('releases retained ambiguous merge authority when a later retry keeps the same head but the PR body digest changes, then posts a fresh receipt', () => {
        const staleBody = relationshipBody('Closes #2372\nOld note.');
        const currentBody = relationshipBody('Closes #2372\nCurrent note.');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: staleBody }),
                pullRequest({ body: staleBody }),
                pullRequest({ body: staleBody, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ body: currentBody }),
                pullRequest({ body: currentBody }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', staleBody, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', staleBody, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('receipt-authority:write:released:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual(['merge:42:head', 'merge:42:head']);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', currentBody, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', currentBody, 2372),
        });
    });

    it('releases retained ambiguous merge authority when a later retry keeps the same head but the closing target changes, then posts a fresh receipt', () => {
        const staleBody = relationshipBody('Closes #2372');
        const currentBody = relationshipBody('Closes #2373');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: staleBody }),
                pullRequest({ body: staleBody }),
                pullRequest({ body: staleBody, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ body: currentBody }),
                pullRequest({ body: currentBody }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', staleBody, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', staleBody, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('receipt-authority:write:released:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls.filter((call) => call.startsWith('merge:42:'))).toEqual(['merge:42:head', 'merge:42:head']);
        expect(calls).not.toContain('complete:2372');
        expect(calls).toContain('complete:2373');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', currentBody, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', currentBody, 2373),
        });
    });

    it('fails closed when an absent authority observation goes stale before the first write', () => {
        const closes = relationshipBody('Closes #2372');
        const hostileAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'terminal',
            receiptId: 'IC_hostile',
            receiptBody: visibleDeliveryReceiptBody(42, 'hostile-head', closes, 2372, 'successful'),
        };
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[], []],
        });
        let currentAuthority = persistedReceiptAuthority();
        let swapBeforeFirstWrite = true;
        port.readDeliveryReceiptAuthority = () => {
            calls.push(`receipt-authority:read:${authorityTrace(currentAuthority)}`);
            return currentAuthority;
        };
        port.writeDeliveryReceiptAuthority = (number, authority, expectedCurrent) => {
            if (swapBeforeFirstWrite) {
                swapBeforeFirstWrite = false;
                currentAuthority = hostileAuthority;
            }
            if (expectedCurrent !== undefined && !sameReceiptAuthorityExpectation(currentAuthority, expectedCurrent)) {
                throw new Error(`PR #${number} delivery receipt authority could not be stored`);
            }
            calls.push(`receipt-authority:write:${authorityTrace(authority)}`);
            currentAuthority = authority;
        };
        port.clearDeliveryReceiptAuthority = (number, expectedCurrent) => {
            if (expectedCurrent !== undefined && !sameReceiptAuthorityExpectation(currentAuthority, expectedCurrent)) {
                throw new Error(`PR #${number} delivery receipt authority could not be cleared`);
            }
            calls.push(`receipt-authority:clear:${authorityTrace(currentAuthority)}`);
            currentAuthority = undefined;
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority could not be stored/i);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1']);
        expect(calls).not.toContain('merge:42:head');
        expect(calls).not.toContain('complete:2372');
        expect(currentAuthority).toEqual(hostileAuthority);
    });

    it('disarms a retained ambiguous merge authority when a later retry sees the PR closed, then lets a reopened head and body deliver', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ state: 'CLOSED', body: closesX }),
                pullRequest({ headRefOid: nextHead, body: closesY }),
                pullRequest({ headRefOid: nextHead, body: closesY }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closesX, 2372),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(calls).not.toContain(`merge:42:${nextHead}`);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closesY, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closesY, 2373),
        });
    });

    it('disarms retained authority from a raw CLOSED UNKNOWN retry before a reopened new head can appear, then lets that head deliver', () => {
        const closes = relationshipBody('Closes #2372');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ state: 'CLOSED', body: closes, mergeable: 'UNKNOWN' }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes, mergeable: 'MERGEABLE' }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closes }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(calls).not.toContain(`merge:42:${nextHead}`);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closes, 2372),
        });
    });

    it('disarms retained authority from a raw CLOSED UNKNOWN retry without trusting an unreadable refresh, so a later new head can deliver', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const nextHead = 'reopened-head';
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX }),
                pullRequest({ body: closesX, mergeable: 'UNKNOWN' }),
                new Error('PR #42 merge recovery became unreadable'),
                pullRequest({ state: 'CLOSED', body: closesX, mergeable: 'UNKNOWN' }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closesY }),
                pullRequest({ state: 'OPEN', headRefOid: nextHead, body: closesY }),
            ],
            dependentSets: [[], [], []],
        });
        const originalMerge = port.merge;
        let rejectOnce = true;
        port.merge = (number, pair, hasDependents) => {
            if (rejectOnce) {
                rejectOnce = false;
                calls.push(`merge:${number}:${pair.head}`);
                throw new DeliveryMergeRejectedError('PR #42 was not merged: gh: HTTP 409: merge result ambiguous');
            }
            originalMerge(number, pair, hasDependents);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/HTTP 409: merge result ambiguous/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closesX, 2372),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closesX, 2372, 'successful'),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, closesY, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, closesY, 2373),
        });
    });

    it('retains the armed receipt authority when merge throws after the PR already became merged, then recovers on retry', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[], []],
        });
        const originalMerge = port.merge;
        let failMergeOnce = true;
        port.merge = (number, pair, hasDependents) => {
            originalMerge(number, pair, hasDependents);
            if (failMergeOnce) {
                failMergeOnce = false;
                throw new Error('merge response lost');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/merge response lost/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
        expect(calls).toContain('complete:2372');
        expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('fails closed when a single current v2 merged receipt lacks retained validation after body drift', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_delivery_42',
                receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_delivery_42',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('retarget:43:main');
        expect(calls).not.toContain('complete:2372');
    });

    it('fails closed when bodyful persisted merged recovery only sees a stale exact receipt listing and proof says a newer receipt exists', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_delivery_42',
                receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_delivery_42',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_hidden_newer' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('retarget:43:main');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_delivery_42');
    });

    it('fails closed when bodyful persisted merged recovery sees a stale middle receipt even though count and newest still match', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesStale = relationshipBody('Closes #2373');
        const closesNewest = relationshipBody('Closes #2375');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: closesStale })],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_z',
                receiptBody: deliveryReceiptBody(42, 'head', closesStale, 2373),
                postMergeValidation: persistedPostMergeValidation('head', closesStale, 2373),
            },
            receipts: [
                {
                    id: 'IC_x',
                    body: deliveryReceiptBody(42, 'head', closesX, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_z',
                    body: deliveryReceiptBody(42, 'head', closesStale, 2373),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
                {
                    id: 'IC_n',
                    body: deliveryReceiptBody(42, 'head', closesNewest, 2375),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:02Z',
                    updatedAt: '2026-08-21T00:00:02Z',
                },
            ],
            deliveryReceiptProof: deliveryReceiptProofForIds(['IC_x', 'IC_y', 'IC_n']),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).toContain('receipt-proof:42:3:IC_n');
        expect(calls).not.toContain('complete:2373');
        expect(calls).not.toContain('retarget:43:main');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_z');
    });

    it('fails closed when already-merged current visible v2 recovery holds a bodyless terminal authority without retained validation', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    mergeable: 'UNKNOWN',
                    mergeStateStatus: 'UNKNOWN',
                    body: relationshipBody('None.'),
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'terminal', receiptId: 'IC_visible_success' },
            receipts: [
                {
                    id: 'IC_visible_success',
                    body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('checks:'))).toHaveLength(0);
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('fails closed when prepared merged recovery sees a title-only edit after receipt arming', () => {
        const closes = relationshipBody('Closes #2372');
        const receiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    title: 'feat(delivery): renamed gate',
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared',
                receiptBody,
                postMergeValidation: {
                    headRefOid: 'head',
                    headRefName: 'feat/gate',
                    baseRefName: 'main',
                    title: 'feat(delivery): add gate',
                    bodySha256: createHash('sha256').update(closes).digest('hex'),
                    trackerTarget: 2372,
                },
            },
            receipts: [
                {
                    id: 'IC_prepared',
                    body: receiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/title changed during delivery/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_prepared');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_prepared');
    });

    it('fails closed when a prepared authority receipt body names X but its stored post-merge validation belongs to Y', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receiptBodyX = visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: bodyY,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_x',
                receiptBody: receiptBodyX,
                postMergeValidation: {
                    headRefOid: 'head',
                    headRefName: 'feat/gate',
                    baseRefName: 'main',
                    bodySha256: createHash('sha256').update(bodyY).digest('hex'),
                    trackerTarget: 2373,
                },
            },
            receipts: [
                {
                    id: 'IC_x',
                    body: receiptBodyX,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_x' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /delivery receipt changed during recovery|delivery receipt authority cannot be proven/i
        );
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it('fails closed when a released bodyful authority sees the same PR merged before any later OPEN delivery re-arms it', () => {
        const closes = relationshipBody('Closes #2372');
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ state: 'CLOSED', body: closes }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], []],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared_bodyful',
                receiptBody: storedReceiptBody,
                postMergeValidation: {
                    headRefOid: 'head',
                    headRefName: 'feat/gate',
                    baseRefName: 'main',
                    bodySha256: createHash('sha256').update(closes).digest('hex'),
                    trackerTarget: 2372,
                },
            },
            receipts: [
                {
                    id: 'IC_prepared_bodyful',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_prepared_bodyful' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_prepared_bodyful',
            receiptBody: storedReceiptBody,
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_prepared_bodyful');
    });

    it('fails closed when a bodyless current v2 authority points at an older wrong-issue receipt', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'terminal', receiptId: 'IC_x' },
            receipts: [
                receipt('IC_x', bodyX, 2372, '2026-08-21T00:00:00Z'),
                receipt('IC_y', bodyY, 2373, '2026-08-21T00:00:01Z'),
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_y' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /delivery receipt authority cannot be proven|delivery receipt changed during recovery/i
        );
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it('releases a bodyless prepared authority after CLOSED, then lets a reopened new head and body deliver', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const nextHead = 'reopened-head';
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ state: 'CLOSED', body: bodyX }),
                pullRequest({ headRefOid: nextHead, body: bodyY }),
                pullRequest({ headRefOid: nextHead, body: bodyY }),
            ],
            dependentSets: [[], []],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared_bodyless',
                postMergeValidation: persistedPostMergeValidation('head', bodyX, 2372),
            },
            receipts: [
                {
                    id: 'IC_prepared_bodyless',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_prepared_bodyless',
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_prepared_bodyless', 'IC_delivery_42_2']);
        expect(calls).toContain(`merge:42:${nextHead}`);
        expect(calls).toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, nextHead, bodyY, 2373, 'successful'),
            postMergeValidation: persistedPostMergeValidation(nextHead, bodyY, 2373),
        });
    });

    it('fails closed when a released bodyless authority sees the same PR merged before any later OPEN delivery re-arms it', () => {
        const closes = relationshipBody('Closes #2372');
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ state: 'CLOSED', body: closes }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], []],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared_bodyless',
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_prepared_bodyless',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_prepared_bodyless' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_prepared_bodyless',
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_prepared_bodyless');
    });

    it('fails closed when a bodyless prepared authority names X but its stored post-merge validation belongs to Y', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receiptBodyX = visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: bodyY,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_x',
                postMergeValidation: {
                    headRefOid: 'head',
                    headRefName: 'feat/gate',
                    baseRefName: 'main',
                    title: 'feat(delivery): add gate',
                    bodySha256: createHash('sha256').update(bodyY).digest('hex'),
                    trackerTarget: 2373,
                },
            },
            receipts: [
                {
                    id: 'IC_x',
                    body: receiptBodyX,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_x' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /delivery receipt changed during recovery|delivery receipt authority cannot be proven/i
        );
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it.each([
        ['merge-authorized', 'IC_bodyless_merge_authorized'],
        ['terminal', 'IC_bodyless_terminal'],
    ] as const)(
        'fails closed when a bodyless %s authority names X but its retained post-merge validation belongs to Y',
        (phase, receiptId) => {
            const bodyX = relationshipBody('Closes #2372');
            const bodyY = relationshipBody('Closes #2373');
            const receiptBodyX = visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful');
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: bodyY,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    }),
                ],
                dependentSets: [[]],
                persistedReceiptAuthority: {
                    phase,
                    receiptId,
                    postMergeValidation: {
                        headRefOid: 'head',
                        headRefName: 'feat/gate',
                        baseRefName: 'main',
                        title: 'feat(delivery): add gate',
                        bodySha256: createHash('sha256').update(bodyY).digest('hex'),
                        trackerTarget: 2373,
                    },
                },
                receipts: [
                    {
                        id: receiptId,
                        body: receiptBodyX,
                        authorNodeId: AUTHOR_BOT_NODE_ID,
                        authorLogin: 'renamed-author[bot]',
                        authorType: 'Bot',
                        createdAt: '2026-08-21T00:00:00Z',
                        updatedAt: '2026-08-21T00:00:00Z',
                    },
                ],
                deliveryReceiptProof: { totalCount: 1, latestCommentId: receiptId },
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt changed during recovery/i);
            expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
            expect(calls).not.toContain(`receipt-authority:write:terminal:${receiptId}`);
        }
    );

    it('re-arms a released bodyful authority during a later OPEN delivery, then recovers from merged state with fresh post-merge validation', () => {
        const closes = relationshipBody('Closes #2372');
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ state: 'CLOSED', body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], [], []],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_rearm_bodyful',
                receiptBody: storedReceiptBody,
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_rearm_bodyful',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_rearm_bodyful' },
        });
        const originalWriteDeliveryReceiptAuthority = port.writeDeliveryReceiptAuthority;
        let failMergeAuthorizedWrite = true;
        port.writeDeliveryReceiptAuthority = (number, authority) => {
            if (authority.phase === 'merge-authorized' && failMergeAuthorizedWrite) {
                failMergeAuthorizedWrite = false;
                throw new Error('authority persistence unavailable');
            }
            originalWriteDeliveryReceiptAuthority(number, authority);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_rearm_bodyful',
            receiptBody: storedReceiptBody,
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/authority persistence unavailable/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_rearm_bodyful',
            receiptBody: storedReceiptBody,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(0);
        expect(calls).toContain('receipt-authority:write:prepared:IC_rearm_bodyful');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_rearm_bodyful');
        expect(calls).toContain('receipt-authority:write:terminal:IC_rearm_bodyful');
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_rearm_bodyful',
            receiptBody: storedReceiptBody,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('appends a fresh visible v2 before re-arming when a released stored v2 is trailed by a legacy v1 on the reopened same head', () => {
        const closes = relationshipBody('Closes #2372');
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ state: 'CLOSED', body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
            ],
            dependentSets: [[], []],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_released_v2',
                receiptBody: storedReceiptBody,
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_released_v2',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_trailing_v1',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/PR #42 is closed/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'released',
            receiptId: 'IC_released_v2',
            receiptBody: storedReceiptBody,
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_released_v2', 'IC_trailing_v1', 'IC_delivery_42_3']);
        expect(receipts.at(-1)?.body).toBe(storedReceiptBody);
        expect(calls).toContain('receipt-authority:write:prepared:IC_delivery_42_3');
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_3');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_3');
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_3',
            receiptBody: storedReceiptBody,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('preserves bodyless prepared merged recovery when the PR is already merged', () => {
        const closes = relationshipBody('Closes #2372');
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared_bodyless',
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_prepared_bodyless',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_prepared_bodyless' },
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('receipt-proof:42:1:IC_prepared_bodyless');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_prepared_bodyless');
        expect(calls).toContain('receipt-authority:write:terminal:IC_prepared_bodyless');
        expect(calls).toContain('complete:2372');
        expect(calls).not.toContain('add-receipt:42');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_prepared_bodyless',
            receiptBody: storedReceiptBody,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('preserves bodyless prepared merged recovery when the stored advisory receipt only recorded skipped evidence', () => {
        const closes = relationshipBody('Closes #2372');
        const storedReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'skipped');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared_skipped',
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_prepared_skipped',
                    body: storedReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_prepared_skipped' },
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('receipt-proof:42:1:IC_prepared_skipped');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_prepared_skipped');
        expect(calls).toContain('receipt-authority:write:terminal:IC_prepared_skipped');
        expect(calls).toContain('complete:2372');
        expect(calls).not.toContain('add-receipt:42');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_prepared_skipped',
            receiptBody: storedReceiptBody,
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it('fails closed when prepared merged recovery only differs on receipt closingIssue versus stored trackerTarget', () => {
        const related = relationshipBody('Related #2372');
        const receiptBody = visibleDeliveryReceiptBody(42, 'head', related, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({
                    state: 'MERGED',
                    body: related,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_prepared',
                receiptBody,
                postMergeValidation: {
                    ...persistedPostMergeValidation('head', related, 2372),
                    trackerTarget: null,
                },
            },
            receipts: [
                {
                    id: 'IC_prepared',
                    body: receiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_prepared' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /delivery receipt changed during recovery|delivery receipt authority cannot be proven/i
        );
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it('fails closed when a bodyless current v2 authority lacks retained validation even if a newer same-key advisory receipt only changes observed CI state', () => {
        const closes = relationshipBody('Closes #2372');
        const receiptA = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const receiptB = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'failed');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'terminal', receiptId: 'IC_a' },
            receipts: [
                {
                    id: 'IC_a',
                    body: receiptA,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_b',
                    body: receiptB,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_b' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({ phase: 'terminal', receiptId: 'IC_a' });
    });

    it('fails closed when a bodyless current v2 authority points at an older same-key receipt with a conflicting admission mode', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            dependentSets: [[]],
            persistedReceiptAuthority: { phase: 'terminal', receiptId: 'IC_advisory' },
            receipts: [
                {
                    id: 'IC_advisory',
                    body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_required',
                    body: composeDeliveryReceipt({
                        pullRequest: 42,
                        head: 'head',
                        bodySha256: createHash('sha256').update(closes).digest('hex'),
                        closingIssue: 2372,
                        ciAdmissionMode: 'required',
                    }),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_required' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls.filter((call) => call.startsWith('retarget:'))).toHaveLength(0);
    });

    it('fails closed when bodyless current v2 merged recovery lacks retained validation for the newest X to Y receipt', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_y',
                receiptBody: deliveryReceiptBody(42, 'head', bodyY, 2373),
            },
            receipts: [
                receipt('IC_x', bodyX, 2372, '2026-08-21T00:00:00Z'),
                receipt('IC_y', bodyY, 2373, '2026-08-21T00:00:01Z'),
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
    });

    it('fails closed when bodyless current v2 merged recovery lacks retained validation for a unique newer X after tied historical X and Y receipts', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_newest_x',
                receiptBody: deliveryReceiptBody(42, 'head', bodyX, 2372),
            },
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00Z'),
                receipt('IC_historical_y', bodyY, 2373, '2026-08-21T00:00:00Z'),
                receipt('IC_newest_x', bodyX, 2372, '2026-08-21T00:00:01Z'),
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('complete:2373');
    });

    it('fails closed instead of using REST comment order to recover Y after equal-timestamp X then Y receipts when retained validation is unavailable', () => {
        const staleBody = relationshipBody('Closes #2372');
        const currentBody = relationshipBody('Closes #2373');
        const receipt = (id: string, body: string, closingIssue: number): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            persistedReceiptAuthority: {
                phase: 'terminal',
                receiptId: 'IC_second',
                receiptBody: deliveryReceiptBody(42, 'head', currentBody, 2373),
            },
            receipts: [receipt('IC_first', staleBody, 2372), receipt('IC_second', currentBody, 2373)],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).not.toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
    });

    it('fails closed instead of trusting REST comment order alone when timestamps disagree and no persisted authority anchor remains', () => {
        const staleBody = relationshipBody('Closes #2372');
        const currentBody = relationshipBody('Closes #2373');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: relationshipBody('None.') })],
            receipts: [
                {
                    id: 'IC_first',
                    body: deliveryReceiptBody(42, 'head', staleBody, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:02Z',
                    updatedAt: '2026-08-21T00:00:02Z',
                },
                {
                    id: 'IC_second',
                    body: deliveryReceiptBody(42, 'head', currentBody, 2373),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_second' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(calls).toContain('receipt-proof:42:2:IC_second');
        expect(calls).not.toContain('receipt-authority:write:merge-authorized:IC_second');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_second');
        expect(calls).not.toContain('complete:2373');
        expect(calls).not.toContain('complete:2372');
    });

    it('refuses to replace merge-authorized authority with a different stale open receipt id', () => {
        const closes = relationshipBody('Closes #2372');
        const currentReceiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'merge-authorized',
                receiptId: 'IC_authorized_r1',
                receiptBody: currentReceiptBody,
            },
            receipts: [
                {
                    id: 'IC_stale_open_r2',
                    body: currentReceiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_stale_open_r2' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt changed during delivery/i);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'merge-authorized',
            receiptId: 'IC_authorized_r1',
            receiptBody: currentReceiptBody,
        });
    });

    it('writes the immutable delivery receipt before merge and then fails closed after mutable-body drift on merged recovery', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[child], [child], []],
        });
        let failOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failOnce) {
                failOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(calls).toContain('merge:42:head');
        expect(calls.indexOf('add-receipt:42')).toBeLessThan(calls.indexOf('merge:42:head'));
        expect(calls.indexOf('receipt-authority:write:prepared:IC_delivery_42_1')).toBeLessThan(
            calls.indexOf('merge:42:head')
        );
        expect(calls.indexOf('merge:42:head')).toBeLessThan(
            calls.indexOf('receipt-authority:write:merge-authorized:IC_delivery_42_1')
        );
        expect(calls.indexOf('receipt-authority:write:merge-authorized:IC_delivery_42_1')).toBeLessThan(
            calls.indexOf('complete:2372')
        );
        expect(calls).not.toContainEqual(expect.stringMatching(/delivered|success/i));

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:merge-authorized:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'receipt-authority:write:terminal:IC_delivery_42_1')).toHaveLength(0);
    });

    it('does not downgrade merge-authorized authority during a same-receipt open retry before late merged recovery', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
            ],
            reviewStates: [
                {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: 'APPROVED',
                    unresolvedThreads: 0,
                },
                {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: 'APPROVED',
                    unresolvedThreads: 0,
                },
                {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: 'APPROVED',
                    unresolvedThreads: 0,
                },
                {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: 'CHANGES_REQUESTED',
                    unresolvedThreads: 0,
                },
            ],
            dependentSets: [[], [], [], []],
        });
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/tracker unavailable/i);
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_delivery_42_1');

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/not approved/i);

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:read:merge-authorized:IC_delivery_42_1');
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(2);
        expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('publishes one current v2 receipt, then fails closed on retry instead of reusing it after merged body drift', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED', body: closes }),
                pullRequest({
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    state: 'MERGED',
                    body: relationshipBody('None.'),
                }),
            ],
            dependentSets: [[], []],
            receipts: [
                {
                    id: 'IC_legacy_v1',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });
        let failOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failOnce) {
                failOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/body changed during delivery/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(1);
    });

    it('reuses a stable current report-bearing receipt when proof shows the historical authority is complete and current', () => {
        const closes = relationshipBody('Closes #2372');
        const currentReceipt = {
            id: 'IC_current_visible_v2',
            body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[]],
            receipts: [currentReceipt],
            deliveryReceiptProof: { totalCount: 1, latestCommentId: 'IC_current_visible_v2' },
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(0);
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
    });

    it('appends a new current receipt instead of reusing a stale X when proof shows a hidden newer Y', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (
            id: string,
            body: string,
            closingIssue: number,
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: deliveryReceiptBody(42, 'head', body, closingIssue),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ body: bodyX }), pullRequest({ body: bodyX })],
            dependentSets: [[]],
            receipts: [
                receipt('IC_historical_x', bodyX, 2372, '2026-08-21T00:00:00.000Z'),
                receipt('IC_hidden_y', bodyY, 2373, '2026-08-21T00:00:01.000Z'),
            ],
        });
        let receiptReads = 0;
        const originalDeliveryReceipts = port.deliveryReceipts;
        port.deliveryReceipts = (number) => {
            receiptReads += 1;
            calls.push(`receipts:${number}`);
            if (receiptReads <= 2) {
                return structuredClone(receipts.slice(0, 1));
            }
            return originalDeliveryReceipts(number);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt was not durably verified/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.at(-1)?.id).toBe('IC_delivery_42_3');
        expect(receipts.at(-1)?.body).toBe(visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'));
        expect(calls).not.toContain('merge:42:head');
        expect(calls).not.toContain('complete:2372');
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);
    });

    it('fails safely when proof never establishes a complete current authority for an open historical receipt', () => {
        const closes = relationshipBody('Closes #2372');
        const currentReceipt = {
            id: 'IC_current_visible_v2',
            body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[]],
            receipts: [currentReceipt],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_hidden_newer' },
        });
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            return structuredClone(receipts.slice(0, 1));
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt was not durably verified/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
    });

    it('keeps a returned receipt id across repeated proof failures so retries never post a second copy', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, receipts, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
                pullRequest({ body: closes }),
            ],
            dependentSets: [[], []],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_hidden_newer' },
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt was not durably verified/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map((entry) => entry.id)).toEqual(['IC_delivery_42_1']);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt was not durably verified/i);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map((entry) => entry.id)).toEqual(['IC_delivery_42_1']);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
    });

    it('names why a delivery receipt was not durably verified and keeps the underlying error', () => {
        const { port, tracker } = fakePort({
            dependentSets: [[], []],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_hidden_newer' },
        });
        let refusal: unknown;

        try {
            deliverPullRequest(42, port, tracker);
        } catch (error) {
            refusal = error;
        }

        expect(refusal).toMatchObject({
            message:
                'PR #42 delivery receipt was not durably verified: PR #42 delivery receipt authority cannot be proven',
            cause: expect.objectContaining({ message: 'PR #42 delivery receipt authority cannot be proven' }),
        });
    });

    it('fails closed when a proof-failed bodyful prepared authority later sees the PR already merged', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, receipts, tracker, persistedReceiptAuthority } = fakePort({
            primary: [
                pullRequest({ body: closes }),
                pullRequest({
                    state: 'MERGED',
                    body: closes,
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                }),
            ],
            dependentSets: [[], []],
            deliveryReceiptProof: { totalCount: 2, latestCommentId: 'IC_hidden_newer' },
        });
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            return structuredClone(receipts.slice(0, 1));
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt was not durably verified/i);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt authority cannot be proven/i);
        expect(receipts.map((entry) => entry.id)).toEqual(['IC_delivery_42_1']);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
        expect(calls).not.toContain('receipt-authority:write:terminal:IC_delivery_42_1');
    });

    it('ignores foreign comments before parsing delivery receipts', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [
                {
                    id: 'IC_foreign_malformed',
                    body: '<!-- sourdaw-delivery-receipt:v1\nmalformed -->',
                    authorNodeId: null,
                    authorLogin: 'contributor',
                    authorType: 'User',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_foreign_copy',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: null,
                    authorLogin: 'jcosta33',
                    authorType: 'User',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('add-receipt:42');
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
    });

    it('fails closed on malformed or edited author-bot receipts', () => {
        const closes = relationshipBody('Closes #2372');
        for (const existing of [
            {
                id: 'IC_malformed',
                body: '<!-- sourdaw-delivery-receipt:v1\nmalformed -->',
                authorNodeId: AUTHOR_BOT_NODE_ID,
                authorLogin: 'renamed-author[bot]',
                authorType: 'Bot',
                createdAt: '2026-08-21T00:00:00Z',
                updatedAt: '2026-08-21T00:00:00Z',
            },
            {
                id: 'IC_edited',
                body: deliveryReceiptBody(42, 'head', closes, 2372),
                authorNodeId: AUTHOR_BOT_NODE_ID,
                authorLogin: 'renamed-author[bot]',
                authorType: 'Bot',
                createdAt: '2026-08-21T00:00:00Z',
                updatedAt: '2026-08-21T00:01:00Z',
            },
        ]) {
            const { port, calls, tracker } = fakePort({
                primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
                receipts: [existing],
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(/invalid delivery receipt/);
            expect(calls).not.toContain('merge:42:head');
        }
    });

    it('rejects an immutable-looking receipt with equal invalid timestamps', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [
                {
                    id: 'IC_invalid_timestamp',
                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: 'not-a-timestamp',
                    updatedAt: 'not-a-timestamp',
                },
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/invalid delivery receipt/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('accepts adjacent byte-identical receipt payloads and chooses the newest authority', () => {
        const closes = relationshipBody('Closes #2372');
        const receipt = {
            id: 'IC_delivery_42',
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [
                receipt,
                {
                    ...receipt,
                    id: 'IC_delivery_42_duplicate',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
    });

    it('appends a report-bearing receipt after legacy same-key receipts before open delivery', () => {
        const closes = relationshipBody('Closes #2372');
        const legacyReceipt = {
            id: 'IC_delivery_42_v1',
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const visibleReceipt = {
            ...legacyReceipt,
            id: 'IC_delivery_42_v2',
            body: composeDeliveryReceipt({
                pullRequest: 42,
                head: 'head',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                closingIssue: 2372,
                ciAdmissionMode: 'advisory',
                observedCiState: 'successful',
            }),
            createdAt: '2026-08-21T00:00:01Z',
            updatedAt: '2026-08-21T00:00:01Z',
        };
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [legacyReceipt, visibleReceipt],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ body }) => body)).toEqual([
            legacyReceipt.body,
            visibleReceipt.body,
            visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        ]);
    });

    it('posts a fresh current receipt when the newest same-key receipt no longer matches the expected state', () => {
        const closes = relationshipBody('Closes #2372');
        const receipt = (
            id: string,
            observedCiState: 'successful' | 'failed',
            createdAt: string
        ): DeliveryReceiptComment => ({
            id,
            body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, observedCiState),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[]],
            receipts: [
                receipt('IC_delivery_42_v3_success', 'successful', '2026-08-21T00:00:00Z'),
                receipt('IC_delivery_42_v3_failed', 'failed', '2026-08-21T00:00:01Z'),
            ],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts.map(({ id }) => id)).toEqual([
            'IC_delivery_42_v3_success',
            'IC_delivery_42_v3_failed',
            'IC_delivery_42_3',
        ]);
        expect(receipts[2]?.body).toBe(visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'));
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
    });

    it('appends report-bearing authority after mixed failed v2 and trailing v1 lineage', () => {
        const closes = relationshipBody('Closes #2372');
        const failedVisibleReceipt = {
            id: 'IC_delivery_42_v2_failed',
            body: composeDeliveryReceipt({
                pullRequest: 42,
                head: 'head',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                closingIssue: 2372,
                ciAdmissionMode: 'advisory',
                observedCiState: 'failed',
            }),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const trailingLegacyReceipt = {
            id: 'IC_delivery_42_v1_trailing',
            body: deliveryReceiptBody(42, 'head', closes, 2372),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:01Z',
            updatedAt: '2026-08-21T00:00:01Z',
        };
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [failedVisibleReceipt, trailingLegacyReceipt],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
    });

    it('appends a successful advisory retry after a failed observation for the same immutable delivery key', () => {
        const closes = relationshipBody('Closes #2372');
        const receipt = (id: string, observedCiState: 'successful' | 'failed'): DeliveryReceiptComment => ({
            id,
            body: visibleDeliveryReceiptBody(42, 'head', closes, 2372, observedCiState),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [receipt('IC_failed', 'failed')],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
    });

    it('reuses a frozen successful advisory receipt across a later failed observation without posting a replacement', () => {
        const closes = relationshipBody('Closes #2372');
        const receiptBody = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes, mergeStateStatus: 'UNSTABLE' }),
                pullRequest({ body: closes, mergeStateStatus: 'UNSTABLE' }),
            ],
            dependentSets: [[]],
            persistedReceiptAuthority: {
                phase: 'prepared',
                receiptId: 'IC_frozen_success',
                receiptBody,
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            receipts: [
                {
                    id: 'IC_frozen_success',
                    body: receiptBody,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
            ],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(0);
        expect(calls).toContain('receipt-authority:read:prepared:IC_frozen_success');
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('complete:2372');
    });

    it('rejects same-key v2 receipts that disagree on admission mode', () => {
        const closes = relationshipBody('Closes #2372');
        const receipt = (id: string, body: string): DeliveryReceiptComment => ({
            id,
            body,
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        });
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes })],
            receipts: [
                receipt(
                    'IC_required',
                    composeDeliveryReceipt({
                        pullRequest: 42,
                        head: 'head',
                        bodySha256: createHash('sha256').update(closes).digest('hex'),
                        closingIssue: 2372,
                        ciAdmissionMode: 'required',
                    })
                ),
                receipt('IC_advisory', visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful')),
            ],
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/invalid delivery receipt lineage|duplicate/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rethrows a failed receipt POST when no new receipt ID appeared after stale pre-reads hid newer authority', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const receipt = (id: string, body: string, createdAt: string): DeliveryReceiptComment => ({
            id,
            body,
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt,
            updatedAt: createdAt,
        });
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ body: bodyX }), pullRequest({ body: bodyX })],
            receipts: [
                receipt(
                    'IC_preexisting_v2_x',
                    visibleDeliveryReceiptBody(42, 'head', bodyX, 2372, 'successful'),
                    '2026-08-21T00:00:00Z'
                ),
                receipt(
                    'IC_hidden_y',
                    visibleDeliveryReceiptBody(42, 'head', bodyY, 2373, 'successful'),
                    '2026-08-21T00:00:01Z'
                ),
            ],
        });
        let receiptReadCount = 0;
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            receiptReadCount += 1;
            if (receiptReadCount <= 2) {
                return structuredClone(receipts.slice(0, 1));
            }
            return structuredClone(receipts);
        };
        port.addDeliveryReceipt = (number, _body) => {
            calls.push(`add-receipt:${number}`);
            throw new Error('delivery receipt post failed before write');
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt post failed before write/);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(0);
        expect(calls.filter((call) => call === 'complete:2373')).toHaveLength(0);
        expect(receipts.map((entry) => entry.id)).toEqual(['IC_preexisting_v2_x', 'IC_hidden_y']);
    });

    it('converges stale retry receipts and finishes already-merged recovery without deleting either comment', () => {
        const closes = relationshipBody('Closes #2372');
        const child = stacked();
        const { port, calls, tracker, receipts } = fakePort({
            primary: [pullRequest({ body: closes }), pullRequest({ body: closes }), pullRequest({ body: closes })],
            dependentSets: [[child], [child], [child], []],
        });
        const addReceipt = port.addDeliveryReceipt;
        let loseFirstResponse = true;
        port.addDeliveryReceipt = (number, body) => {
            const receipt = addReceipt(number, body);
            if (loseFirstResponse) {
                loseFirstResponse = false;
                throw new Error('delivery receipt response was lost');
            }
            return receipt;
        };
        let receiptReadCount = 0;
        port.deliveryReceipts = (number) => {
            calls.push(`receipts:${number}`);
            receiptReadCount += 1;
            if (receiptReadCount <= 3) {
                return [];
            }
            return structuredClone(receipts);
        };
        let failTrackerOnce = true;
        tracker.complete = (issueNumber) => {
            calls.push(`complete:${issueNumber}`);
            if (failTrackerOnce) {
                failTrackerOnce = false;
                throw new Error('tracker unavailable');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/delivery receipt response was lost/);
        expect(receipts).toHaveLength(1);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /PR #42.*merged.*issue #2372.*tracker unavailable/i
        );
        expect(receipts).toHaveLength(2);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');

        deliverPullRequest(42, port, tracker);

        expect(receipts.map((receipt) => receipt.id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(receipts[0]?.body).toBe(receipts[1]?.body);
        expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(2);
        expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
    });

    it('posts and persists a current-body report-bearing receipt instead of reusing a stale body-digest receipt on the same head and issue', () => {
        const staleBody = relationshipBody('Closes #2372\nOld note.');
        const currentBody = relationshipBody('Closes #2372\nCurrent note.');
        const staleDigestReceipt = {
            id: 'IC_stale_digest',
            body: composeDeliveryReceipt({
                pullRequest: 42,
                head: 'head',
                bodySha256: createHash('sha256').update(staleBody).digest('hex'),
                closingIssue: 2372,
                ciAdmissionMode: 'advisory',
                observedCiState: 'successful',
            }),
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorLogin: 'renamed-author[bot]',
            authorType: 'Bot',
            createdAt: '2026-08-21T00:00:00Z',
            updatedAt: '2026-08-21T00:00:00Z',
        };
        const { port, calls, receipts, tracker } = fakePort({
            primary: [pullRequest({ body: currentBody }), pullRequest({ body: currentBody })],
            dependentSets: [[]],
            receipts: [staleDigestReceipt],
        });

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(calls).toContain('receipt-authority:write:prepared:IC_delivery_42_2');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_2');
        expect(receipts[1]?.body).toBe(visibleDeliveryReceiptBody(42, 'head', currentBody, 2372, 'successful'));
    });

    it('recovers a lost add-comment response from the unique newest canonical receipt', () => {
        const { port, calls, receipts } = fakePort({ failAddReceiptOnce: true, dependentSets: [[], []] });

        deliverPullRequest(42, port);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
        expect(receipts).toHaveLength(1);
        expect(calls).toContain('merge:42:head');
    });

    it('merges the expected head and retargets stable dependents', () => {
        const { port, calls } = fakePort();

        deliverPullRequest(42, port);

        expect(calls).toEqual(expect.arrayContaining(['merge:42:head', 'retarget:43:main']));
    });

    it('accepts a fresh author-App merge', () => {
        const { port, calls } = fakePort({ mergedByActorNodeIdAfterMerge: AUTHOR_BOT_NODE_ID });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it.each([REVIEWER_BOT_NODE_ID, ORCHESTRATOR_USER_NODE_ID])(
        'refuses tracker completion when a fresh merge names actor %s',
        (actor) => {
            const { port, calls, tracker } = fakePort({ mergedByActorNodeIdAfterMerge: actor });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                /fresh merge was not performed by the author App/
            );

            expect(calls).toContain('merge:42:head');
            expect(calls.some((call) => call.startsWith('complete:'))).toBe(false);
        }
    );

    it('rejects head drift during delivery', () => {
        const { port, calls } = fakePort({ primary: [pullRequest(), pullRequest({ headRefOid: 'moved' })] });

        expect(() => deliverPullRequest(42, port)).toThrow(/headRefOid changed/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('allows base movement during delivery when the feature head and mergeability stay stable', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ baseRefOid: 'base-before' }), pullRequest({ baseRefOid: 'base-after' })],
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it('rejects mergeability drift after harmless base movement', () => {
        const { port, calls } = fakePort({
            primary: [
                pullRequest({ mergeable: 'MERGEABLE', baseRefOid: 'base-before' }),
                pullRequest({ mergeable: 'CONFLICTING', baseRefOid: 'base-after' }),
            ],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/conflicting changes/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects structural conflicts regardless of advisory CI state', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeable: 'CONFLICTING', mergeStateStatus: 'CLEAN' })],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/conflicting changes/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('refreshes a transient UNKNOWN structural mergeability once and then delivers', () => {
        const { port, calls } = fakePort({
            primary: [
                pullRequest({ mergeable: 'UNKNOWN' }),
                pullRequest({ mergeable: 'MERGEABLE' }),
                pullRequest({ mergeable: 'MERGEABLE' }),
            ],
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
        expect(calls.filter((call) => call === 'wait-for-mergeability')).toHaveLength(1);
    });

    it('rejects release/x to main retargeting while refreshing UNKNOWN structural mergeability', () => {
        const { port, calls } = fakePort({
            primary: [
                pullRequest({ mergeable: 'UNKNOWN', baseRefName: 'release/x' }),
                pullRequest({ mergeable: 'MERGEABLE', baseRefName: 'main' }),
            ],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/baseRefName changed during delivery/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects structural mergeability that remains UNKNOWN after one refresh', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeable: 'UNKNOWN' }), pullRequest({ mergeable: 'UNKNOWN' })],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/remained UNKNOWN after 1 refresh/);
        expect(calls).not.toContain('merge:42:head');
        expect(calls.filter((call) => call === 'wait-for-mergeability')).toHaveLength(1);
    });

    it('rejects a persistent UNKNOWN structural mergeability at the second validation point', () => {
        const { port, calls } = fakePort({
            primary: [
                pullRequest({ mergeable: 'MERGEABLE' }),
                pullRequest({ mergeable: 'UNKNOWN' }),
                pullRequest({ mergeable: 'UNKNOWN' }),
            ],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/remained UNKNOWN after 1 refresh/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects base-branch changes during delivery', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest(), pullRequest({ baseRefName: 'release/1.0' })],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/baseRefName changed/);
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * A retarget moves the base and leaves the head, the approval and the merge state untouched, so
     * every other gate here still reads green while the squash lands on a branch nobody reviewed
     * the change against.
     */
    it('refuses a pull request retargeted away from the trunk before delivery', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ baseRefName: 'release/1.0' }), pullRequest({ baseRefName: 'release/1.0' })],
        });

        let thrown: unknown;
        try {
            deliverPullRequest(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(calls, 'a pull request retargeted to release/1.0 was squash-merged onto it').not.toContain(
            'merge:42:head'
        );
        expect(String(thrown)).toMatch(/PR #42 targets release\/1\.0, not main; deliver merges into main only/);
        expect(calls.some((call) => call.startsWith('retarget:'))).toBe(false);
    });

    /**
     * The already-merged path does not merge anything, but it does retarget every dependent onto
     * the merged pull request's base. A substituted base there moves the whole stack onto it.
     */
    it('refuses to repair dependents onto a substituted base', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ state: 'MERGED', baseRefName: 'release/1.0' })],
        });

        let thrown: unknown;
        try {
            deliverPullRequest(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(calls, 'dependents were retargeted onto the substituted base release/1.0').not.toContainEqual(
            expect.stringMatching(/^retarget:/)
        );
        expect(String(thrown)).toMatch(/PR #42 targets release\/1\.0, not main/);
    });

    it('names the base it found, the base it requires, and the way out', () => {
        const { port } = fakePort({
            primary: [pullRequest({ baseRefName: 'agent/parent' }), pullRequest({ baseRefName: 'agent/parent' })],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(
            /targets agent\/parent, not main.*Deliver the pull request this one is stacked on, which retargets this one/s
        );
    });

    it('delivers the trunk base the lane tooling opens every pull request against', () => {
        expect(REQUIRED_BASE_BRANCH).toBe('main');
        const { port, calls } = fakePort({ primary: [pullRequest(), pullRequest()] });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it('rejects unresolved review before merge', () => {
        const { port, calls } = fakePort({
            review: {
                latestReviewerReviewDatabaseId: null,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 1,
            },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/unresolved review/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects missing reviewer approval on the current head', () => {
        const { port, calls } = fakePort({
            review: {
                latestReviewerReviewDatabaseId: null,
                latestReviewerStateOnHead: null,
                unresolvedThreads: 0,
            },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/not approved by the required reviewer actor/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects reviewer approval drift between the first and second pre-merge checks', () => {
        const { port, calls } = fakePort({
            reviewStates: [
                {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: 'APPROVED',
                    unresolvedThreads: 0,
                },
                {
                    latestReviewerReviewDatabaseId: null,
                    latestReviewerStateOnHead: null,
                    unresolvedThreads: 0,
                },
            ],
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/not approved by the required reviewer actor/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects a review thread opened during receipt I/O at the post-receipt review check', () => {
        const { port, calls } = fakePort({
            reviewStateOnReceiptRead: {
                latestReviewerReviewDatabaseId: null,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 1,
            },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/unresolved review thread/);
        expect(calls.filter((call) => call.startsWith('review:'))).toHaveLength(2);
        expect(calls.indexOf('receipts:42')).toBeLessThan(calls.lastIndexOf('review:42:head'));
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects a base retargeted during receipt I/O before the final authority snapshot', () => {
        const { port, calls } = fakePort({ primaryBaseRefNameOnReceiptRead: 'release/1.0' });

        expect(() => deliverPullRequest(42, port)).toThrow(/baseRefName changed during delivery/);
        expect(calls).toContain('receipts:42');
        expect(calls).not.toContain('merge:42:head');
    });

    it.each(['COMMENTED', 'CHANGES_REQUESTED'])('rejects reviewer state %s', (state) => {
        const { port, calls } = fakePort({
            review: {
                latestReviewerReviewDatabaseId: null,
                latestReviewerStateOnHead: state,
                unresolvedThreads: 0,
            },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/not approved/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('merges when the recorded delivery authorization binds the live reviewer approval', () => {
        const digest = 'd'.repeat(64);
        const { port, calls } = fakePort({
            review: {
                latestReviewerReviewDatabaseId: 777,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 0,
            },
            deliveryAuthorization: {
                kind: 'required',
                authorization: {
                    reviewId: 777,
                    approvalReviewId: 777,
                    evidenceManifestDigest: digest,
                    unresolvedThreads: 0,
                    intent: 'deliver',
                },
                dossierDigest: digest,
            },
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('delivery-authorization:42:head');
    });

    it('merges a legacy bundle head without any recorded delivery authorization', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ createdAt: PRE_RISK_PLAN_CREATED_AT })],
            deliveryAuthorization: { kind: 'legacy' },
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it.each([
        ['created after the risk-plan policy', POST_RISK_PLAN_CREATED_AT],
        ['created at the risk-plan policy instant', RISK_PLAN_POLICY_CUTOVER],
    ])('refuses a plan-less bundle for a pull request %s before any remote write', (_label, createdAt) => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ createdAt })],
            deliveryAuthorization: { kind: 'legacy' },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(
            /plan-less review bundle cannot authorize a pull request created after the risk-plan policy.*review:prepare/
        );
        expect(calls).not.toContain('merge:42:head');
        expect(calls).not.toContain('add-receipt:42');
        expect(calls.filter((call) => call.startsWith('receipt-authority:write'))).toHaveLength(0);
    });

    it.each(['', 'yesterday', '2026-13-45T00:00:00Z'])(
        'refuses a plan-less bundle when the pull-request creation instant %j is malformed',
        (createdAt) => {
            const { port, calls } = fakePort({
                primary: [pullRequest({ createdAt })],
                deliveryAuthorization: { kind: 'legacy' },
            });

            expect(() => deliverPullRequest(42, port)).toThrow(/creation instant .* is malformed/);
            expect(calls).not.toContain('merge:42:head');
            expect(calls).not.toContain('add-receipt:42');
        }
    );

    it('delivers a pull request created after the risk-plan policy through its required authorization', () => {
        const digest = 'd'.repeat(64);
        const { port, calls } = fakePort({
            primary: [pullRequest({ createdAt: POST_RISK_PLAN_CREATED_AT })],
            review: {
                latestReviewerReviewDatabaseId: 777,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 0,
            },
            deliveryAuthorization: {
                kind: 'required',
                authorization: {
                    reviewId: 777,
                    approvalReviewId: 777,
                    evidenceManifestDigest: digest,
                    unresolvedThreads: 0,
                    intent: 'deliver',
                },
                dossierDigest: digest,
            },
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it('rejects a planned bundle whose dossier records no delivery authorization', () => {
        const { port, calls } = fakePort({
            deliveryAuthorization: { kind: 'required', authorization: undefined, dossierDigest: 'd'.repeat(64) },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/carries no recorded delivery authorization/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects a delivery authorization bound to a different dossier digest', () => {
        const { port, calls } = fakePort({
            review: {
                latestReviewerReviewDatabaseId: 777,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 0,
            },
            deliveryAuthorization: {
                kind: 'required',
                authorization: {
                    reviewId: 777,
                    approvalReviewId: 777,
                    evidenceManifestDigest: 'd'.repeat(64),
                    unresolvedThreads: 0,
                    intent: 'deliver',
                },
                dossierDigest: 'e'.repeat(64),
            },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/does not bind the dossier digest/);
        expect(calls).not.toContain('merge:42:head');
    });

    it.each([
        ['a stale reviewer approval review id', { reviewId: 778, approvalReviewId: 777, liveReviewerId: 777 }],
        ['a mismatched approval review id', { reviewId: 777, approvalReviewId: 778, liveReviewerId: 777 }],
        [
            'no identifiable live reviewer approval review',
            { reviewId: 777, approvalReviewId: 777, liveReviewerId: null },
        ],
    ])('rejects a delivery authorization bound to %s', (_label, { reviewId, approvalReviewId, liveReviewerId }) => {
        const digest = 'd'.repeat(64);
        const { port, calls } = fakePort({
            review: {
                latestReviewerReviewDatabaseId: liveReviewerId,
                latestReviewerStateOnHead: 'APPROVED',
                unresolvedThreads: 0,
            },
            deliveryAuthorization: {
                kind: 'required',
                authorization: {
                    reviewId,
                    approvalReviewId,
                    evidenceManifestDigest: digest,
                    unresolvedThreads: 0,
                    intent: 'deliver',
                },
                dossierDigest: digest,
            },
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/does not bind the live reviewer approval review/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('merges when the local working tree is unrelated to the pull-request head', () => {
        const { port, calls } = fakePort();

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it('rejects a draft pull request', () => {
        const { port, calls } = fakePort({ primary: [pullRequest({ isDraft: true })] });

        expect(() => deliverPullRequest(42, port)).toThrow(/draft/);
        expect(calls).not.toContain('merge:42:head');
    });

    it.each([
        { ciState: 'successful', mergeStateStatus: 'UNSTABLE', headCheckRuns: [checkRun()] },
        { ciState: 'failed', mergeStateStatus: 'CLEAN', headCheckRuns: [checkRun({ conclusion: 'FAILURE' })] },
        {
            ciState: 'pending',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [checkRun({ status: 'IN_PROGRESS', conclusion: null })],
        },
        { ciState: 'absent', mergeStateStatus: 'UNSTABLE', headCheckRuns: [] as HeadCheckRun[] },
        {
            ciState: 'skipped',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [
                checkRun({ name: 'Validation / Rust workspace and collaboration server', conclusion: 'SKIPPED' }),
            ],
        },
        {
            ciState: 'cancelled',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED' }), checkRun()],
        },
        { ciState: 'unstable', mergeStateStatus: 'CLEAN', headCheckRuns: supersededRunCheckRuns() },
        {
            ciState: 'malformed',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [checkRun({ status: 'COMPLETED', conclusion: null })],
        },
        { ciState: 'unavailable', mergeStateStatus: 'CLEAN', headCheckRuns: new Error('check rollup offline') },
    ])('merges with $ciState CI evidence while CI admission is advisory', ({ mergeStateStatus, headCheckRuns }) => {
        const forbiddenGateRead = new Error('advisory delivery must not read gated workflow evidence');
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus }), pullRequest({ mergeStateStatus })],
            gateRequiredCheckNames: forbiddenGateRead,
            headCheckRuns,
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('gate-required-check-names');
        expect(calls.filter((call) => call.startsWith('checks:'))).not.toEqual([]);
    });

    it('carries the live workflow without consulting its gate read under advisory admission', async () => {
        const liveSummary = JSON.parse(await gateWorkflowSummary(LIVE_WORKFLOW_SOURCE, LIVE_CALLED_SOURCES)) as {
            called: Record<string, { jobs?: Record<string, unknown> }>;
        };
        expect(Object.keys(liveSummary.called).sort()).toEqual(['./.github/workflows/validation.yml']);
        const liveWorkflow = parse(LIVE_WORKFLOW_SOURCE) as {
            jobs?: Record<string, { name?: unknown; needs?: unknown }>;
        };
        expect(liveWorkflow.jobs?.gate?.needs).toEqual(['preflight', 'scope', 'validation']);
        expect(liveWorkflow.jobs).not.toHaveProperty('e2e-build');
        const advisoryGateReadRefusal = new Error('the gate read must not run under advisory admission');
        const { port, calls } = fakePort({ gateRequiredCheckNames: advisoryGateReadRefusal });

        deliverPullRequest(42, port);

        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('gate-required-check-names');

        const blocked = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            gateRequiredCheckNames: advisoryGateReadRefusal,
            headCheckRuns: [checkRun({ status: 'IN_PROGRESS', conclusion: null })],
            requiredStatusCheckContexts: ['Gate'],
        });
        expect(() => deliverPullRequest(42, blocked.port)).toThrow(
            'PR #42 merge state is BLOCKED on required check(s): Gate'
        );
        expect(blocked.calls).not.toContain('gate-required-check-names');
        expect(blocked.calls).not.toContain('merge:42:head');
    });

    it('refuses a BLOCKED head before any remote write, naming the pending required check, and releases the lock', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [checkRun({ status: 'IN_PROGRESS', conclusion: null })],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow('PR #42 merge state is BLOCKED on required check(s): Gate');

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            // The lock module only retains the ref once `markRemoteMutationAttempt` has fired; its
            // absence here is what proves the refusal happened before any remote mutation.
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('refuses a BLOCKED head whose required checks are all green, blaming a review thread or another ruleset rule rather than a check', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-green-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [checkRun({ status: 'COMPLETED', conclusion: 'SUCCESS' })],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow(
                'PR #42 merge state is BLOCKED although every required check succeeded; the block is an ' +
                    'unresolved review thread, the review decision, or another ruleset rule'
            );

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('refuses a BLOCKED head whose required check turned red after an older green attempt, naming the check', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-newest-red-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ startedAt: PUSH_RUN_START }),
                checkRun({ conclusion: 'FAILURE', startedAt: REVIEW_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow('PR #42 merge state is BLOCKED on required check(s): Gate');

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('reads a BLOCKED head whose required check recovered after an older red attempt as green, blaming a review thread or another ruleset rule', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-newest-green-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ conclusion: 'FAILURE', startedAt: PUSH_RUN_START }),
                checkRun({ startedAt: REVIEW_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow(
                'PR #42 merge state is BLOCKED although every required check succeeded; the block is an ' +
                    'unresolved review thread, the review decision, or another ruleset rule'
            );

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('refuses a BLOCKED head whose required check has a newer attempt still in flight, naming the check whether the newest attempt is pending or failed', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-inflight-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ startedAt: PUSH_RUN_START }),
                checkRun({ status: 'IN_PROGRESS', conclusion: null, startedAt: REVIEW_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow('PR #42 merge state is BLOCKED on required check(s): Gate');

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('reads a BLOCKED head whose required check failed between two green attempts as green, blaming a review thread or another ruleset rule', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-retired-mid-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ startedAt: PUSH_RUN_START }),
                checkRun({ conclusion: 'FAILURE', startedAt: REVIEW_RUN_START }),
                checkRun({ startedAt: LATER_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow(
                'PR #42 merge state is BLOCKED although every required check succeeded; the block is an ' +
                    'unresolved review thread, the review decision, or another ruleset rule'
            );

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('refuses a BLOCKED head whose required check has a failure and a success sharing one start, naming the check', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-tied-start-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ conclusion: 'FAILURE', startedAt: PUSH_RUN_START }),
                checkRun({ startedAt: PUSH_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow('PR #42 merge state is BLOCKED on required check(s): Gate');

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('reads a BLOCKED head whose required check ended skipped after an older failure as green, blaming a review thread or another ruleset rule', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-skipped-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ startedAt: PUSH_RUN_START }),
                checkRun({ conclusion: 'FAILURE', startedAt: REVIEW_RUN_START }),
                checkRun({ conclusion: 'SKIPPED', startedAt: LATER_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow(
                'PR #42 merge state is BLOCKED although every required check succeeded; the block is an ' +
                    'unresolved review thread, the review decision, or another ruleset rule'
            );

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('reads a BLOCKED head whose only newer failure belongs to a different check name as green, blaming a review thread or another ruleset rule', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-other-name-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Lint', conclusion: 'FAILURE', startedAt: REVIEW_RUN_START }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow(
                'PR #42 merge state is BLOCKED although every required check succeeded; the block is an ' +
                    'unresolved review thread, the review decision, or another ruleset rule'
            );

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    // An attempt GitHub reports no start for supersedes nothing: the green
    // attempt cannot be proven newer than the settled failure beside it, so
    // the context stays unsatisfied and the refusal names the check rather
    // than reading the head as satisfied.
    it('refuses a BLOCKED head whose only green attempt reports no start beside a settled failure, naming the check', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-blocked-startless-green-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            headCheckRuns: [
                checkRun({ conclusion: 'FAILURE', startedAt: PUSH_RUN_START }),
                checkRun({ startedAt: null }),
            ],
            requiredStatusCheckContexts: ['Gate'],
        });

        try {
            await expect(
                withPullRequestDeliveryLock(root, 42, async ({ markRemoteMutationKnownAbsent }) => {
                    deliverPullRequest(42, port, tracker, markRemoteMutationKnownAbsent);
                })
            ).rejects.toThrow('PR #42 merge state is BLOCKED on required check(s): Gate');

            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(deliveryLockExists(root, 42)).toBe(false);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }, 30_000);

    it('refuses a BLOCKED head even when the live ruleset cannot be read, naming the check(s) as unlistable', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'BLOCKED' })],
            requiredStatusCheckContexts: new Error('ruleset endpoint offline'),
        });

        expect(() => deliverPullRequest(42, port)).toThrow(
            'PR #42 merge state is BLOCKED and the required checks could not be listed'
        );
        expect(calls).not.toContain('add-receipt:42');
        expect(calls).not.toContain('merge:42:head');
    });

    it('merges an UNSTABLE head with a failed advisory Gate check, because CI admission stays advisory outside BLOCKED', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' }), pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [checkRun({ conclusion: 'FAILURE' })],
        });

        deliverPullRequest(42, port);

        expect(calls).toContain('add-receipt:42');
        expect(calls).toContain('merge:42:head');
    });

    it.each([
        { ciState: 'successful', mergeStateStatus: 'UNSTABLE', headCheckRuns: [checkRun()] },
        { ciState: 'failed', mergeStateStatus: 'CLEAN', headCheckRuns: [checkRun({ conclusion: 'FAILURE' })] },
        {
            ciState: 'pending',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [checkRun({ status: 'IN_PROGRESS', conclusion: null })],
        },
        { ciState: 'absent', mergeStateStatus: 'UNSTABLE', headCheckRuns: [] as HeadCheckRun[] },
        {
            ciState: 'skipped',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [
                checkRun({ name: 'Validation / Rust workspace and collaboration server', conclusion: 'SKIPPED' }),
            ],
        },
        {
            ciState: 'cancelled',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED' }), checkRun()],
        },
        { ciState: 'unstable', mergeStateStatus: 'CLEAN', headCheckRuns: supersededRunCheckRuns() },
        {
            ciState: 'malformed',
            mergeStateStatus: 'CLEAN',
            headCheckRuns: [checkRun({ status: 'COMPLETED', conclusion: null })],
        },
        { ciState: 'unavailable', mergeStateStatus: 'CLEAN', headCheckRuns: new Error('check rollup offline') },
    ])(
        'writes advisory delivery receipts with the normalized $ciState CI state from head-check evidence',
        ({ ciState, mergeStateStatus, headCheckRuns }) => {
            const { port, receipts } = fakePort({
                primary: [pullRequest({ mergeStateStatus }), pullRequest({ mergeStateStatus })],
                headCheckRuns,
            });

            deliverPullRequest(42, port);

            expect(receipts).toHaveLength(1);
            expect(receipts[0]?.body).toContain('Delivery receipt for PR #42.');
            expect(receipts[0]?.body).toContain('- CI admission: advisory');
            expect(receipts[0]?.body).toContain(`- Observed CI state: ${ciState}`);
        }
    );

    it.each([
        {
            headCheckRuns: [
                checkRun({ name: '', status: 'COMPLETED', conclusion: 'SUCCESS' }),
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
            ],
        },
        {
            headCheckRuns: [
                checkRun({ name: '', status: 'COMPLETED', conclusion: 'SUCCESS' }),
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
            ],
        },
        {
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
                checkRun({ name: '', status: 'COMPLETED', conclusion: 'SUCCESS' }),
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
            ],
        },
        {
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
                checkRun({ name: '', status: 'COMPLETED', conclusion: 'SUCCESS' }),
            ],
        },
        {
            headCheckRuns: [
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
                checkRun({ name: '', status: 'COMPLETED', conclusion: 'SUCCESS' }),
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
            ],
        },
        {
            headCheckRuns: [
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
                checkRun({ name: '', status: 'COMPLETED', conclusion: 'SUCCESS' }),
            ],
        },
    ] satisfies Array<{ headCheckRuns: HeadCheckRun[] }>)(
        'writes malformed advisory evidence for the same mixed pending, failed, and malformed head in any order %#',
        ({ headCheckRuns }) => {
            const { port, receipts } = fakePort({
                primary: [pullRequest(), pullRequest()],
                headCheckRuns,
            });

            deliverPullRequest(42, port);

            expect(receipts).toHaveLength(1);
            expect(receipts[0]?.body).toContain('- Observed CI state: malformed');
        }
    );

    it.each([
        {
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
            ],
        },
        {
            headCheckRuns: [
                checkRun({ name: 'Validation / Unit suite 1/4', conclusion: 'FAILURE' }),
                checkRun({ name: 'Validation / Lint', status: 'IN_PROGRESS', conclusion: null }),
            ],
        },
    ] satisfies Array<{ headCheckRuns: HeadCheckRun[] }>)(
        'writes failed advisory evidence for the same mixed pending and failed head in any order %#',
        ({ headCheckRuns }) => {
            const { port, receipts } = fakePort({
                primary: [pullRequest(), pullRequest()],
                headCheckRuns,
            });

            deliverPullRequest(42, port);

            expect(receipts).toHaveLength(1);
            expect(receipts[0]?.body).toContain('- Observed CI state: failed');
        }
    );

    it('restores required-CI authority after a final unreadable rollup so a changed receipt body can deliver on retry', () => {
        const closesX = relationshipBody('Closes #2372');
        const closesY = relationshipBody('Closes #2373');
        const { port, calls, tracker, persistedReceiptAuthority, receipts } = fakePort({
            primary: [
                pullRequest({ body: closesX, mergeStateStatus: 'CLEAN' }),
                pullRequest({ body: closesX, mergeStateStatus: 'UNSTABLE' }),
                pullRequest({ body: closesY, mergeStateStatus: 'CLEAN' }),
                pullRequest({ body: closesY, mergeStateStatus: 'CLEAN' }),
            ],
            dependentSets: [[], []],
            headCheckRunReads: [new Error('PR #42 check rollup is unreadable')],
        });

        expect(() => deliverPullRequestWithRequiredCi(42, port, tracker)).toThrow(/check rollup is unreadable/);
        expect(calls).not.toContain('merge:42:head');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: requiredDeliveryReceiptBody(42, 'head', closesX, 2372),
        });
        expect(calls).not.toContain('complete:2372');
        expect(calls).not.toContain('complete:2373');

        deliverPullRequestWithRequiredCi(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(receipts.map(({ id }) => id)).toEqual(['IC_delivery_42_1', 'IC_delivery_42_2']);
        expect(receipts[1]?.body).toBe(requiredDeliveryReceiptBody(42, 'head', closesY, 2373));
        expect(calls).toContain('merge:42:head');
        expect(calls).not.toContain('complete:2372');
        expect(calls).toContain('complete:2373');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: requiredDeliveryReceiptBody(42, 'head', closesY, 2373),
            postMergeValidation: persistedPostMergeValidation('head', closesY, 2373),
        });
    });

    it.each([
        { finalMergeStateStatus: 'UNSTABLE', observedCiState: 'unstable' },
        { finalMergeStateStatus: 'DIRTY', observedCiState: 'failed' },
    ] satisfies Array<{
        finalMergeStateStatus: 'UNSTABLE' | 'DIRTY';
        observedCiState: 'unstable' | 'failed';
    }>)(
        'replaces the staged advisory receipt when the final same-head snapshot drifts to $finalMergeStateStatus',
        ({ finalMergeStateStatus, observedCiState }) => {
            const closes = relationshipBody('Closes #2372');
            const finalHeadCheckRuns =
                finalMergeStateStatus === 'UNSTABLE'
                    ? supersededRunCheckRuns()
                    : ([checkRun({ conclusion: 'FAILURE' })] satisfies HeadCheckRun[]);
            const { port, calls, receipts, persistedReceiptAuthority, tracker } = fakePort({
                primary: [
                    pullRequest({ body: closes, mergeStateStatus: 'CLEAN' }),
                    pullRequest({ body: closes, mergeStateStatus: finalMergeStateStatus }),
                ],
                dependentSets: [[], []],
                headCheckRunReads: [[checkRun()], finalHeadCheckRuns],
            });

            deliverPullRequest(42, port, tracker);

            expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
            expect(calls.lastIndexOf('add-receipt:42')).toBeLessThan(calls.indexOf('merge:42:head'));
            expect(receipts.map((receipt) => receipt.body)).toEqual([
                visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
                visibleDeliveryReceiptBody(42, 'head', closes, 2372, observedCiState),
            ]);
            expect(persistedReceiptAuthority()).toEqual({
                phase: 'terminal',
                receiptId: 'IC_delivery_42_2',
                receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, observedCiState),
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            });
        }
    );

    it('recovers the replacement advisory receipt after a final CI-drift restaging merge response is lost, without posting a third receipt', () => {
        const closes = relationshipBody('Closes #2372');
        const { port, calls, receipts, persistedReceiptAuthority, tracker } = fakePort({
            primary: [
                pullRequest({ body: closes, mergeStateStatus: 'CLEAN' }),
                pullRequest({ body: closes, mergeStateStatus: 'UNSTABLE' }),
            ],
            dependentSets: [[], []],
            headCheckRunReads: [[checkRun()], supersededRunCheckRuns()],
        });
        const originalMerge = port.merge;
        let failMergeOnce = true;
        port.merge = (number, pair, hasDependents) => {
            originalMerge(number, pair, hasDependents);
            if (failMergeOnce) {
                failMergeOnce = false;
                throw new Error('merge response lost');
            }
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/merge response lost/i);
        expect(receipts.map((receipt) => receipt.body)).toEqual([
            visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'unstable'),
        ]);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'unstable'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
        expect(calls).not.toContain('complete:2372');

        deliverPullRequest(42, port, tracker);

        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(2);
        expect(calls).toContain('receipt-authority:read:prepared:IC_delivery_42_2');
        expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_2');
        expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_2');
        expect(calls).toContain('complete:2372');
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'unstable'),
            postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
        });
    });

    it.each(['BLOCKED', 'BEHIND', 'DIRTY', 'DRAFT', 'UNKNOWN'])(
        'rejects merge state %s and names it, because it reports something other than checks',
        (mergeStateStatus) => {
            const { port, calls } = fakePort({
                primary: [pullRequest({ mergeStateStatus })],
                headCheckRuns: [checkRun()],
            });

            let thrown: unknown;
            try {
                deliverPullRequestWithRequiredCi(42, port);
            } catch (error) {
                thrown = error;
            }

            expect(String(thrown)).toBe(`Error: PR #42 merge state is ${mergeStateStatus}`);
            expect(calls).not.toContain('merge:42:head');
        }
    );

    /**
     * A CLEAN head is decided by GitHub's own aggregate, so the rollup is never read for it — the
     * fake refuses to hand one back, and this delivery never asks.
     */
    it('merges a CLEAN head without reading its check rollup', () => {
        const { port, calls } = fakePort({ primary: [pullRequest(), pullRequest()] });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
        expect(calls.filter((call) => call.startsWith('checks:'))).toEqual([]);
    });

    /**
     * A cancelled run can leave its `Gate` behind on the head even when a later run on the same commit
     * passed, which is what makes GitHub call the head UNSTABLE here.
     */
    it('merges an UNSTABLE head whose only non-success runs were cancelled and whose Gate succeeded', () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: withGatedCoverage(supersededRunCheckRuns()),
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * `NEUTRAL` is a check that ran and reached no verdict. It is deliberately absent from the
     * tolerated conclusions: an undecided result is not a passing one, which is the same reason a
     * cancellation with no success beside it refuses.
     */
    it.each(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'NEUTRAL'])(
        'refuses an UNSTABLE head carrying a check that concluded %s',
        (conclusion) => {
            const { port, calls } = fakePort({
                primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
                headCheckRuns: [
                    ...supersededRunCheckRuns(),
                    checkRun({ name: 'Validation / Unit suite 1/4', conclusion }),
                ],
            });

            let thrown: unknown;
            try {
                deliverPullRequestWithRequiredCi(42, port);
            } catch (error) {
                thrown = error;
            }

            expect(String(thrown)).toBe(
                `Error: PR #42 merge state is UNSTABLE and check Validation / Unit suite 1/4 concluded ${conclusion}`
            );
            expect(calls).not.toContain('merge:42:head');
        }
    );

    /**
     * The shape PR #2981 stranded on: `Unit suite 2/4` failed on a runner-setup step under the push
     * run, and the approved-review run re-executed that same check name green on the same commit. The
     * head carries both attempts, the newest is the verdict, and counting the retired one refuses a
     * head whose every check has since been decided.
     */
    it('refuses an UNSTABLE head whose failed check was rerun to success on the same commit', () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: [
                ...withGatedCoverage(supersededRunCheckRuns()),
                checkRun({ name: 'Validation / Unit suite 2/4', conclusion: 'FAILURE', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Unit suite 2/4', startedAt: REVIEW_RUN_START }),
            ],
        });

        expect(() => deliverPullRequestWithRequiredCi(42, port)).toThrow(
            'PR #42 merge state is UNSTABLE and check Validation / Unit suite 2/4 concluded FAILURE'
        );
        expect(calls).not.toContain('add-receipt:42');
        expect(calls).not.toContain('merge:42:head');
    });

    it('still retires a non-FAILURE verdict such as TIMED_OUT behind a later success on the same commit', () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: [
                ...withGatedCoverage(supersededRunCheckRuns()),
                checkRun({ name: 'Validation / Unit suite 2/4', conclusion: 'TIMED_OUT', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Unit suite 2/4', startedAt: REVIEW_RUN_START }),
            ],
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * The same two attempts the other way round: the rerun is the one that failed, so the earlier
     * success is the retired attempt and the head carries a live failure.
     */
    it('refuses an UNSTABLE head whose newest attempt under a name failed after an earlier success', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...supersededRunCheckRuns(),
                checkRun({ name: 'Validation / Unit suite 2/4', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Unit suite 2/4', conclusion: 'FAILURE', startedAt: REVIEW_RUN_START }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Unit suite 2/4 concluded FAILURE'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    it('refuses an UNSTABLE head whose failed check was never rerun', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...supersededRunCheckRuns(),
                checkRun({ name: 'Validation / Unit suite 2/4', conclusion: 'FAILURE', startedAt: PUSH_RUN_START }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Unit suite 2/4 concluded FAILURE'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * Recency cuts the other way too: an earlier success is no verdict on a head whose newest attempt
     * under that name is still running.
     */
    it('refuses an UNSTABLE head whose newest attempt under a name is still running', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...supersededRunCheckRuns(),
                checkRun({ name: 'Validation / Unit suite 2/4', startedAt: PUSH_RUN_START }),
                checkRun({
                    name: 'Validation / Unit suite 2/4',
                    status: 'IN_PROGRESS',
                    conclusion: null,
                    startedAt: REVIEW_RUN_START,
                }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Unit suite 2/4 is still IN_PROGRESS'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * A failure is retired only by a later attempt that reached a verdict of its own and can be proven
     * later. A cancellation, a skip, and a run still in flight decide nothing; two attempts sharing a
     * start, or one GitHub reports no start for, order nothing. Each of these would merge over a real
     * failure if it counted as the newer word.
     *
     * Health gates no longer subscribe to `pull_request_review`, so this repository no longer mints
     * that skip itself. A skipped later attempt from any other path is still the same shape: it must
     * not stamp a retiring non-verdict over a genuine failure.
     */
    it.each([
        { shape: 'a later cancellation', later: { conclusion: 'CANCELLED', startedAt: REVIEW_RUN_START } },
        { shape: 'a later skip', later: { conclusion: 'SKIPPED', startedAt: REVIEW_RUN_START } },
        {
            shape: 'a later run still in flight',
            later: { status: 'IN_PROGRESS', conclusion: null, startedAt: REVIEW_RUN_START },
        },
        { shape: 'a success that started in the same instant', later: { startedAt: PUSH_RUN_START } },
        { shape: 'a success GitHub reports no start for', later: { startedAt: null } },
    ])('keeps refusing a failed check that only $shape stands beside', ({ later }) => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...supersededRunCheckRuns(),
                checkRun({ name: 'Validation / Unit suite 2/4', conclusion: 'FAILURE', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Unit suite 2/4', ...later }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Unit suite 2/4 concluded FAILURE'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    it('refuses an UNSTABLE head whose checks have not all settled', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...supersededRunCheckRuns(),
                checkRun({ name: 'End-to-end 3/12', status: 'IN_PROGRESS', conclusion: null }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check End-to-end 3/12 is still IN_PROGRESS'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * `Gate` is the one check the branch ruleset requires. A head where every run of it was
     * cancelled has never been decided, however tidy the rest of the rollup looks.
     */
    it('refuses an UNSTABLE head whose cancelled runs never left a successful Gate', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED' }),
                checkRun({ name: 'Gate', conclusion: 'CANCELLED' }),
                checkRun({ name: 'Validation / Lint' }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe('Error: PR #42 merge state is UNSTABLE and no Gate check succeeded on head');
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * The rule serves the legs `Gate` needs that carry a job-level `if:` on `decide`'s scope output,
     * which the fixtures below derive from a static workflow rather than list. The unit shards are
     * not among `Gate`'s needs, and a skipped matrix job reports under its unexpanded template name
     * rather than a shard name, so this rule cannot decide a shard either way. A scope-gated leg is
     * skipped by the workflow's own path-filter decision, re-evaluated on the current diff, and a
     * fixed head's changed-file set only shrinks as the merge base advances, so that decision only
     * ever moves true to false. A later `SKIPPED` under a cancelled name is therefore the scope
     * decision of record, and the head is green by design and merges.
     */
    it('merges an UNSTABLE head whose cancelled scope-gated leg was skipped by a later run', () => {
        expect(gatingCheckNames.has('Validation / Lint')).toBe(true);
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' }), pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: withGatedCoverage([
                checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Lint', conclusion: 'SKIPPED', startedAt: REVIEW_RUN_START }),
                checkRun(),
            ]),
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * A skip only speaks for the cancellation beside it when it is the newer attempt. One that
     * started before the cancellation it stands beside proves nothing about what the workflow
     * decided afterward, so the cancelled name stays undecided.
     */
    it('refuses an UNSTABLE head whose scope-gated skip started before its cancellation', () => {
        expect(gatingCheckNames.has('Validation / Lint')).toBe(true);
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', conclusion: 'SKIPPED', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED', startedAt: REVIEW_RUN_START }),
                checkRun(),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Lint was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * The static shape of `Validation / Dependency review` — the dependency scan reporting through the
     * validation lane — when a cancelled attempt is followed only by later skips. `Gate` passes on
     * `skipped`, so a green `Gate` is not a dependency verdict, and the skips are not one either.
     * `Gate` needs that leg through the lane, which is why `deliver` refused PR #2795's head when
     * the scan still reported under its own name.
     */
    it('refuses an UNSTABLE head whose cancelled validation-lane leg never succeeded', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...supersededRunCheckRuns(),
                checkRun({ name: 'Validation / Dependency review', conclusion: 'CANCELLED' }),
                checkRun({ name: 'Validation / Dependency review', conclusion: 'SKIPPED' }),
                checkRun({ name: 'Validation / Dependency review', conclusion: 'SKIPPED' }),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Dependency review was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * A skip GitHub reports no start for cannot prove it is the later word either, so it cannot
     * retire the cancellation beside it.
     */
    it('refuses an UNSTABLE head whose later scope-gated skip carries no start', () => {
        expect(gatingCheckNames.has('Validation / Lint')).toBe(true);
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Validation / Lint', conclusion: 'SKIPPED', startedAt: null }),
                checkRun(),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Lint was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * A skip only speaks for the cancellation it shares a name with. `skippedAfter` also checks
     * `candidate.name === attempt.name`, so a later skip under a different gating name — however
     * recent — cannot retire a cancellation it never re-ran.
     */
    it('refuses an UNSTABLE head whose cancellation is skipped beside under another gating name', () => {
        expect(gatingCheckNames.has('Validation / Lint')).toBe(true);
        expect(gatingCheckNames.has('Validation / Affected unit tests')).toBe(true);
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Validation / Lint', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
                checkRun({
                    name: 'Validation / Affected unit tests',
                    conclusion: 'SKIPPED',
                    startedAt: REVIEW_RUN_START,
                }),
                checkRun(),
            ],
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Validation / Lint was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * A scope-skipped matrix job reports one check run under the declared name with its
     * `${{{matrix.shard}}}` expression still in it, not under the per-combination names running
     * shards report under — observed live on this repository's own heads. That raw template name is
     * the only shape a later skip of a cancelled shard can carry, so it retires the cancellation
     * through the alias, never as a satisfying success.
     */
    it('merges an UNSTABLE head whose cancelled unit shard was retired by the raw template skip name', async () => {
        const requiredNames = await gatingNamesFor(unitMatrixWorkflow);
        const skipAliases = await gatingSkipAliasesFor(unitMatrixWorkflow);
        expect(requiredNames.has('Unit suite 4/4')).toBe(true);
        expect(skipAliases.get('Unit suite 4/4')).toBe('Unit suite ${{ matrix.shard }}/4');
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' }), pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Unit suite 4/4', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
                checkRun({
                    name: 'Unit suite ${{ matrix.shard }}/4',
                    conclusion: 'SKIPPED',
                    startedAt: REVIEW_RUN_START,
                }),
                checkRun(),
            ],
            gateRequiredCheckNames: requiredNames,
            gateRequiredSkipAliases: skipAliases,
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * The alias carries recency rules with it: a raw-template skip that started at or before the
     * cancellation proves nothing about the workflow's later decision, so the cancelled shard stays
     * undecided.
     */
    it('refuses an UNSTABLE head whose raw template skip is not newer than the cancelled shard', async () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Unit suite 4/4', conclusion: 'CANCELLED', startedAt: REVIEW_RUN_START }),
                checkRun({
                    name: 'Unit suite ${{ matrix.shard }}/4',
                    conclusion: 'SKIPPED',
                    startedAt: PUSH_RUN_START,
                }),
                checkRun(),
            ],
            gateRequiredCheckNames: await gatingNamesFor(unitMatrixWorkflow),
            gateRequiredSkipAliases: await gatingSkipAliasesFor(unitMatrixWorkflow),
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Unit suite 4/4 was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * `Nightly failure report` belongs to nightly.yml, not to the workflow `Gate` needs, so it is
     * outside `Gate`'s gating set whether or not a dispatch of that workflow put it on this head.
     * Its silence decides nothing — and refusing on it would refuse every delivery.
     */
    it('merges an UNSTABLE head whose only undecided cancellation is a check the gate does not need', () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: [
                ...withGatedCoverage(supersededRunCheckRuns()),
                checkRun({ name: 'Nightly failure report', conclusion: 'CANCELLED' }),
                checkRun({ name: 'Nightly failure report', conclusion: 'SKIPPED' }),
            ],
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * A cancelled name is judged against the jobs `Gate` needs, not against the whole rollup, so a
     * check that has left the gating set stops blocking and one that joins it starts.
     */
    it('refuses only the cancelled names the supplied gating set contains', () => {
        const checkRuns = [
            ...supersededRunCheckRuns(),
            checkRun({ name: 'Secret scan', conclusion: 'CANCELLED' }),
            checkRun({ name: 'Secret scan', conclusion: 'SKIPPED' }),
        ];
        const tolerated = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' }), pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: checkRuns,
            gateRequiredCheckNames: new Set(['Gate', 'Validation / Lint']),
        });

        deliverPullRequestWithRequiredCi(42, tolerated.port);

        expect(tolerated.calls).toContain('merge:42:head');

        const refused = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: checkRuns,
            gateRequiredCheckNames: new Set(['Gate', 'Validation / Lint', 'Secret scan']),
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, refused.port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Secret scan was cancelled and never succeeded on head'
        );
        expect(refused.calls).not.toContain('merge:42:head');
    });

    /**
     * The merge a hard-locked field indent used to wave through. `lint` declares `name: Lint` at
     * indent 6 — legal YAML, accepted by GitHub, reported as the check `Lint` — and a reader that
     * only looked for job fields at indent 4 saw no name at all, derived `lint`, and matched nothing
     * on a head where `Lint` was cancelled with no success beside it. Deriving the gating set
     * through the real parser is what turns that silent merge into this refusal.
     */
    it('refuses a head whose cancelled check belongs to a gated job declaring its name at a deeper indent', async () => {
        const workflowSource = [
            'name: Health gates',
            'jobs:',
            '  lint:',
            '      name: Lint',
            '      runs-on: ubuntu-latest',
            '  gate:',
            '    name: Gate',
            '    needs: lint',
        ].join('\n');
        const derived = await gatingNamesFor(workflowSource);

        expect([...derived]).toEqual(['Lint']);
        expect(parserCheckName(workflowSource, 'lint')).toBe('Lint');

        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Lint', conclusion: 'CANCELLED' }),
                checkRun({ name: 'Rust workspace and collaboration server', conclusion: 'SKIPPED' }),
                checkRun(),
            ],
            gateRequiredCheckNames: derived,
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Lint was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * The promotion issue #2924 anticipates: `unit` joins the gate's `needs`, and GitHub reports one
     * check per shard under the substituted name. The literal name this gate used to derive matched
     * none of those four, so a shard cancelled with no success beside it merged with no verdict.
     */
    const unitMatrixWorkflow = [
        'name: Health gates',
        'jobs:',
        '  unit:',
        '    name: Unit suite ${{ matrix.shard }}/4',
        '    strategy:',
        '      matrix:',
        '        shard: [1, 2, 3, 4]',
        '  gate:',
        '    name: Gate',
        '    needs: unit',
    ].join('\n');

    function passingUnitShards(shards: number[]): HeadCheckRun[] {
        return shards.map((shard) => checkRun({ name: `Unit suite ${shard}/4`, startedAt: REVIEW_RUN_START }));
    }

    it('refuses a head whose one matrix shard was cancelled and never succeeded', async () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                ...passingUnitShards([1, 2, 3]),
                checkRun({ name: 'Unit suite 4/4', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
                checkRun(),
            ],
            gateRequiredCheckNames: await gatingNamesFor(unitMatrixWorkflow),
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and check Unit suite 4/4 was cancelled and never succeeded on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    it('merges a head carrying a success under every matrix shard name', async () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: [
                ...passingUnitShards([1, 2, 3, 4]),
                checkRun({ name: 'Unit suite 4/4', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START }),
                checkRun(),
            ],
            gateRequiredCheckNames: await gatingNamesFor(unitMatrixWorkflow),
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * A required name with no check on the head at all carries no verdict in either direction: the
     * shard was never scheduled, or the name this reader derived matches nothing GitHub reported.
     * This used to merge, which is exactly the coverage gap the absence refusal exists to close.
     */
    it('refuses a head from which a required matrix shard name is absent altogether', async () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [...passingUnitShards([1, 2, 3]), checkRun()],
            gateRequiredCheckNames: await gatingNamesFor(unitMatrixWorkflow),
            gateRequiredSkipAliases: await gatingSkipAliasesFor(unitMatrixWorkflow),
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and required check Unit suite 4/4 never reported on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * A scope-skipped matrix job reports one check run under the raw template name and none under
     * the shard names, so the template run is the report for every shard it stands for. Absence
     * reads it through the alias — the same map `skippedAfter` consults — and the head merges on
     * the workflow's own scope decision instead of refusing on names that were decided, not absent.
     */
    it('merges a head whose matrix leg was scope-skipped, its template name standing for every shard', async () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' }), pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({
                    name: 'Unit suite ${{ matrix.shard }}/4',
                    conclusion: 'SKIPPED',
                    startedAt: REVIEW_RUN_START,
                }),
                checkRun(),
            ],
            gateRequiredCheckNames: await gatingNamesFor(unitMatrixWorkflow),
            gateRequiredSkipAliases: await gatingSkipAliasesFor(unitMatrixWorkflow),
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    /**
     * The absence refusal keys on the name alone, so a required name that never reported refuses
     * whatever the rest of the rollup looks like — even a head where nothing was cancelled and the
     * gate itself succeeded.
     */
    const singleLegWorkflow = [
        'name: Health gates',
        'jobs:',
        '  scan:',
        '    name: Dependency scan',
        '  gate:',
        '    name: Gate',
        '    needs: scan',
    ].join('\n');

    it('refuses an UNSTABLE head whose required leg name never reported beside an otherwise green rollup', async () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [checkRun()],
            gateRequiredCheckNames: await gatingNamesFor(singleLegWorkflow),
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            'Error: PR #42 merge state is UNSTABLE and required check Dependency scan never reported on head'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * Two gated jobs rendering one check name collapse into a single rollup name, where one job's
     * success would answer for the other job's cancellation and neither verdict can be told apart.
     * The read refuses the workflow itself — naming both jobs — so no head under it can merge on
     * that name's evidence.
     */
    const collidingJobsWorkflow = [
        'name: Health gates',
        'jobs:',
        '  build:',
        '    name: Shared check',
        '  scan:',
        '    name: Shared check',
        '  gate:',
        '    name: Gate',
        '    needs: [build, scan]',
    ].join('\n');

    it('refuses two gated jobs that render one check name, naming both jobs', async () => {
        expect(await refusalFor(collidingJobsWorkflow)).toBe(
            `Error: the build and scan jobs in ${WORKFLOW_PATH} both report the check name ` +
                'Shared check, which GitHub reports as one check name this gate cannot tell apart'
        );
    });

    it('refuses a head whose one colliding check name carries a success and a cancellation from two gated jobs', async () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [
                checkRun({ name: 'Shared check', conclusion: 'SUCCESS', startedAt: PUSH_RUN_START }),
                checkRun({ name: 'Shared check', conclusion: 'CANCELLED', startedAt: REVIEW_RUN_START }),
                checkRun(),
            ],
            gateRequiredCheckNames: await refusalErrorFor(collidingJobsWorkflow),
        });

        let thrown: unknown;
        try {
            deliverPullRequestWithRequiredCi(42, port);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(
            `Error: the build and scan jobs in ${WORKFLOW_PATH} both report the check name ` +
                'Shared check, which GitHub reports as one check name this gate cannot tell apart'
        );
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * The rule keys on a cancellation, not on the absence of a success: a job the workflow simply
     * never ran on this head has nothing to supersede and nothing to prove.
     */
    it('merges an UNSTABLE head carrying a check that only ever skipped and never cancelled', () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: [
                ...withGatedCoverage(supersededRunCheckRuns()),
                checkRun({ name: 'Windows device layer', conclusion: 'SKIPPED' }),
                checkRun({ name: 'Windows device layer', conclusion: 'SKIPPED' }),
            ],
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
    });

    it('refuses an UNSTABLE head with no checks at all', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [],
        });

        expect(() => deliverPullRequestWithRequiredCi(42, port)).toThrow(/no Gate check succeeded on head/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('refuses an UNSTABLE head carrying a conclusion it does not recognize', () => {
        const { port, calls } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'UNSTABLE' })],
            headCheckRuns: [...supersededRunCheckRuns(), checkRun({ name: 'CodeQL', conclusion: 'STALE' })],
        });

        expect(() => deliverPullRequestWithRequiredCi(42, port)).toThrow(/check CodeQL concluded STALE/);
        expect(calls).not.toContain('merge:42:head');
    });

    /**
     * The rollup read can refuse, and a dependent's snapshot is read again immediately after the
     * squash has landed. A transient failure there would leave the dependents pointing at a merged
     * branch with the issue still open, so check evidence is fetched only where it is judged: for
     * the head being delivered, before the merge, and nowhere else. This fake refuses to hand back a
     * dependent's rollup at all, so a delivery that asks for one throws.
     */
    it('merges an UNSTABLE head and retargets dependents without reading a dependent rollup', () => {
        const unstable = { mergeStateStatus: 'UNSTABLE' };
        const { port, calls } = fakePort({
            primary: [pullRequest(unstable), pullRequest(unstable)],
            headCheckRuns: withGatedCoverage(supersededRunCheckRuns()),
        });

        deliverPullRequestWithRequiredCi(42, port);

        expect(calls).toContain('merge:42:head');
        expect(calls).toContain('retarget:43:main');
        expect(calls.filter((call) => call.startsWith('checks:'))).toEqual(['checks:42:head', 'checks:42:head']);
    });
    it('rejects an aggregate CHANGES_REQUESTED decision', () => {
        const { port, calls } = fakePort({ primary: [pullRequest({ reviewDecision: 'CHANGES_REQUESTED' })] });

        expect(() => deliverPullRequest(42, port)).toThrow(/requested changes/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects dependent drift during delivery', () => {
        const before = stacked();
        const after = stacked({ headRefOid: 'moved' });
        const { port, calls } = fakePort({ dependentSets: [[before], [after]] });

        expect(() => deliverPullRequest(42, port)).toThrow(/stacked PR #43 changed/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects dependent-set additions during delivery', () => {
        const first = stacked();
        const added = stacked({ number: 44, headRefName: 'feat/other', headRefOid: 'other-head' });
        const { port, calls } = fakePort({ dependentSets: [[first], [first, added]] });

        expect(() => deliverPullRequest(42, port)).toThrow(/set changed/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('rejects stacked delivery when GitHub deletes merged branches', () => {
        const { port, calls } = fakePort({ deletesMergedBranches: true });

        expect(() => deliverPullRequest(42, port)).toThrow(/automatic merged-branch deletion/);
        expect(calls).not.toContain('merge:42:head');
    });

    it('repairs dependents after an interrupted post-merge retarget', () => {
        const child = stacked();
        const sibling = stacked({ number: 44, headRefName: 'feat/sibling', headRefOid: 'sibling-head' });
        const { port, calls } = fakePort({
            primary: [
                pullRequest(),
                pullRequest(),
                pullRequest({ mergedByActorNodeId: AUTHOR_BOT_NODE_ID, state: 'MERGED' }),
            ],
            dependentSets: [[child, sibling], [child, sibling], [sibling]],
            failRetargetOnce: 44,
        });

        expect(() => deliverPullRequest(42, port)).toThrow(/retarget 44 failed/);
        expect(calls).toContain('merge:42:head');

        deliverPullRequest(42, port);

        expect(calls.filter((call) => call === 'retarget:44:main')).toHaveLength(2);
        expect(calls).toContain('PR #42 was already merged; repaired 1 remaining dependent(s)');
        expect(calls.filter((call) => call.startsWith('checks:'))).toEqual(['checks:42:head', 'checks:42:head']);
    });

    it.each([
        ['empty', body.replace('Change.', '')],
        ['title echo', body.replace('Change.', 'feat(delivery): add gate')],
        ['title remainder', body.replace('Change.', 'add gate')],
        ['duplicate', `${body}\n### 🎯 What does this PR do?\nAgain.`],
        [
            'out-of-order',
            body.replace(
                '### 🎯 What does this PR do?\nChange.\n### 🧪 How to test\nRun.',
                '### 🧪 How to test\nRun.\n### 🎯 What does this PR do?\nChange.'
            ),
        ],
    ])('rejects %s pull-request body sections', (_case, invalidBody) => {
        const { port, calls } = fakePort({ primary: [pullRequest({ body: invalidBody })] });

        expect(() => deliverPullRequest(42, port)).toThrow(/body/);
        expect(calls).not.toContain('merge:42:head');
    });

    describe('already-merged repair without persisted receipt authority', () => {
        it('tolerates missing receipt authority and absent receipt on GitHub when no tracker action remains', () => {
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: relationshipBody('None.'),
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    }),
                ],
                dependentSets: [[]],
                receipts: [],
                persistedReceiptAuthority: undefined,
            });

            expect(() => deliverPullRequest(42, port, tracker)).not.toThrow();
            expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
            expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('add-receipt:'))).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('merge-commit-message:'))).toHaveLength(0);
        });

        it.each([
            ['carries a trailing newline', (message: string) => `${message}\n`],
            [
                'carries the co-author trailer block GitHub appends',
                (message: string) =>
                    `${message}\n\n---------\n\nCo-authored-by: a <a@example.test>\nCo-authored-by: b <b@example.test>\n`,
            ],
        ])('completes the closing issue when the merge commit message %s', (_label, decorate) => {
            const closes = relationshipBody('Closes #2372');
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                ],
                dependentSets: [[]],
                receipts: [],
                persistedReceiptAuthority: undefined,
                mergeCommitMessages: { [MERGE_COMMIT_OID]: decorate(squashMessage(closes)) },
            });

            deliverPullRequest(42, port, tracker);

            expect(calls).toContain('complete:2372');
        });

        it.each([
            [
                'the body was edited after merge to close an issue the merged commit never named',
                squashMessage(relationshipBody('None.')),
            ],
            [
                'GitHub line-wrapped the body it composed for an older merge',
                squashMessage(relationshipBody('Closes #2372')).replace('issues & additional', 'issues &\nadditional'),
            ],
            [
                'the merged commit carries a trailer other than co-authors',
                `${squashMessage(relationshipBody('Closes #2372'))}\n\nSigned-off-by: someone <s@example.test>`,
            ],
            ['the pull request was retitled after merge', squashMessage(relationshipBody('Closes #2372'), 'feat: old')],
        ])('refuses to close the target when %s', (_label, mergedMessage) => {
            const closes = relationshipBody('Closes #2372');
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                ],
                dependentSets: [[]],
                receipts: [],
                persistedReceiptAuthority: undefined,
                mergeCommitMessages: { [MERGE_COMMIT_OID]: mergedMessage },
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                /closing target #2372 cannot be bound to the merged commit.*close it by hand/
            );
            expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('add-receipt:'))).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('receipt-authority:write'))).toHaveLength(0);
        });

        it.each([
            ['absent', {}],
            ['null', { mergeCommit: null }],
        ])('refuses to close the target when the merge commit is %s', (_label, mergeCommit) => {
            const closes = relationshipBody('Closes #2372');
            const { port, calls, tracker } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        ...mergeCommit,
                    }),
                ],
                dependentSets: [[]],
                receipts: [],
                persistedReceiptAuthority: undefined,
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(
                /closing target #2372 cannot be bound to the merged commit/
            );
            expect(calls.filter((call) => call.startsWith('complete:'))).toHaveLength(0);
            expect(calls.filter((call) => call.startsWith('add-receipt:'))).toHaveLength(0);
        });

        it('mints missing delivery receipt and completes issue when merged with missing receipt authority and an open closing issue', () => {
            const closes = relationshipBody('Closes #2372');
            const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                ],
                dependentSets: [[]],
                receipts: [],
                persistedReceiptAuthority: undefined,
                mergeCommitMessages: { [MERGE_COMMIT_OID]: squashMessage(closes) },
            });

            expect(() => deliverPullRequest(42, port, tracker)).not.toThrow();
            expect(calls).toContain(`merge-commit-message:${MERGE_COMMIT_OID}`);
            expect(calls).toContain('add-receipt:42');
            expect(calls).toContain('complete:2372');
            expect(calls).toContain('receipt-authority:write:merge-authorized:IC_delivery_42_1');
            expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
            expect(calls).toContain('PR #42 was already merged; repaired 0 remaining dependent(s)');
            const authority = persistedReceiptAuthority();
            expect(authority?.phase).toBe('terminal');
            if (authority?.phase === 'terminal') {
                expect(authority.postMergeValidation).toEqual(persistedPostMergeValidation('head', closes, 2372));
            }
        });

        it('mints missing delivery receipt and retargets remaining dependents when merged with missing receipt authority and stacked children', () => {
            const child = stacked();
            const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: relationshipBody('None.'),
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    }),
                ],
                dependentSets: [[child], []],
                receipts: [],
                persistedReceiptAuthority: undefined,
            });

            expect(() => deliverPullRequest(42, port, tracker)).not.toThrow();
            expect(calls).toContain('add-receipt:42');
            expect(calls).toContain('retarget:43:main');
            expect(calls).toContain('PR #42 was already merged; repaired 1 remaining dependent(s)');
            const authority = persistedReceiptAuthority();
            expect(authority?.phase).toBe('terminal');
            if (authority?.phase === 'terminal') {
                expect(authority.postMergeValidation).toEqual({
                    headRefOid: 'head',
                    headRefName: 'feat/gate',
                    baseRefName: 'main',
                    title: 'feat(delivery): add gate',
                    bodySha256: createHash('sha256').update(relationshipBody('None.')).digest('hex'),
                    trackerTarget: null,
                });
            }
        });

        it('idempotently repairs an already-merged pull request on a second delivery run using the persisted terminal authority', () => {
            const closes = relationshipBody('Closes #2372');
            const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
                primary: [
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                    pullRequest({
                        state: 'MERGED',
                        body: closes,
                        mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                        mergeCommit: { oid: MERGE_COMMIT_OID },
                    }),
                ],
                dependentSets: [[], []],
                receipts: [],
                persistedReceiptAuthority: undefined,
                mergeCommitMessages: { [MERGE_COMMIT_OID]: squashMessage(closes) },
            });

            expect(() => deliverPullRequest(42, port, tracker)).not.toThrow();
            expect(calls).toContain('add-receipt:42');
            expect(calls).toContain('complete:2372');
            expect(calls).toContain('receipt-authority:write:terminal:IC_delivery_42_1');
            expect(persistedReceiptAuthority()?.phase).toBe('terminal');

            expect(() => deliverPullRequest(42, port, tracker)).not.toThrow();
            expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
            expect(calls.filter((call) => call === 'complete:2372')).toHaveLength(2);
            expect(
                calls.filter((call) => call === 'PR #42 was already merged; repaired 0 remaining dependent(s)')
            ).toHaveLength(2);
            const authority = persistedReceiptAuthority();
            expect(authority?.phase).toBe('terminal');
            if (authority?.phase === 'terminal') {
                expect(authority.postMergeValidation).toEqual(persistedPostMergeValidation('head', closes, 2372));
            }
        });
    });
});

describe('Gate provenance', () => {
    const modes = [
        ['advisory', deliverPullRequest],
        ['required', deliverPullRequestWithRequiredCi],
    ] as const;
    const draftFailure = gateWorkflowRun(100, 'head', [gateAttempt(1, 'failure', 1002, 'skipped')]);
    const cancelledRun = gateWorkflowRun(101, 'head', [gateAttempt(1, 'cancelled', 1102, 'cancelled')]);
    const greenRun = gateWorkflowRun(102, 'head', [gateAttempt(1, 'success', 1202)]);
    const clean = gateProvenanceFor([greenRun]);
    function cancelledAttemptWith(conclusion: string): GateWorkflowAttemptFixture {
        const attempt = gateAttempt(1, 'cancelled', 1102);
        return { ...attempt, jobs: [...attempt.jobs, { id: 1100, name: 'Validation / Lint', conclusion }] };
    }
    const draftFailureAfterGreen = gateWorkflowRun(103, 'head', [gateAttempt(1, 'failure', 1302, 'skipped')]);

    const refusals: Array<[string, GateProvenanceFacts, RegExp]> = [
        [
            'a commit status named Gate',
            { ...clean, commitStatusContexts: ['ci/other', 'Gate'] },
            /commit status named Gate/,
        ],
        [
            'a Gate check run from another app',
            {
                ...clean,
                gateCheckRuns: [
                    ...clean.gateCheckRuns,
                    {
                        id: 999,
                        status: 'completed',
                        conclusion: 'success',
                        appNodeId: 'MDM6QXBwOTk5OTk=',
                        checkSuiteId: greenRun.checkSuiteId,
                    },
                ],
            },
            /check run 999 named Gate is not the health-gates Gate job/,
        ],
        [
            'a GitHub Actions Gate check run outside every health-gates pull_request suite',
            {
                ...clean,
                gateCheckRuns: [
                    ...clean.gateCheckRuns,
                    {
                        id: 999,
                        status: 'completed',
                        conclusion: 'success',
                        appNodeId: ACTIONS_APP_NODE_ID,
                        checkSuiteId: 4242,
                    },
                ],
            },
            /check run 999 named Gate is not the health-gates Gate job/,
        ],
        [
            'a health-gates run for another head',
            gateProvenanceFor([gateWorkflowRun(102, 'other-head', greenRun.attempts)]),
            /no health-gates pull_request run/,
        ],
        [
            'a newest Gate that has not succeeded',
            {
                ...clean,
                gateCheckRuns: clean.gateCheckRuns.map((run) => ({
                    ...run,
                    status: 'in_progress',
                    conclusion: null,
                })),
            },
            /newest Gate check run 1202 is in_progress/,
        ],
        [
            'a newest Gate that is not the latest attempt Gate job of the newest run',
            {
                ...clean,
                workflowRuns: [gateWorkflowRun(102, 'head', [gateAttempt(1, 'success', 1302)])],
                gateCheckRuns: clean.gateCheckRuns.map((run) => ({ ...run, checkSuiteId: 1020 })),
            },
            /newest Gate check run 1202 is not the Gate job 1302/,
        ],
        ['no Gate check run at all', { ...clean, gateCheckRuns: [] }, /no Gate check run/],
        [
            'a real Gate failure retried to green on the same head',
            gateProvenanceFor([
                gateWorkflowRun(102, 'head', [gateAttempt(1, 'failure', 1202), gateAttempt(2, 'success', 1302)]),
            ]),
            /attempt 1 of health-gates run 102 failed.*push a new commit/,
        ],
        [
            'an earlier real failure under an older run beside a later green run',
            gateProvenanceFor([gateWorkflowRun(100, 'head', [gateAttempt(1, 'failure', 1002)]), greenRun]),
            /attempt 1 of health-gates run 100 failed/,
        ],
        [
            'a cancelled non-draft attempt whose Validation job had already failed',
            gateProvenanceFor([gateWorkflowRun(101, 'head', [cancelledAttemptWith('failure')]), greenRun]),
            /attempt 1 of health-gates run 101 failed/,
        ],
        [
            'a cancelled non-draft attempt whose Validation job had already timed out',
            gateProvenanceFor([gateWorkflowRun(101, 'head', [cancelledAttemptWith('timed_out')]), greenRun]),
            /attempt 1 of health-gates run 101 failed/,
        ],
        [
            'a newest Gate job that concluded failure on a draft run after an earlier green run',
            gateProvenanceFor([greenRun, draftFailureAfterGreen]),
            /newest Gate check run 1302 is failure/,
        ],
        [
            'a run whose attempts are incompletely listed',
            gateProvenanceFor([gateWorkflowRun(102, 'head', [gateAttempt(2, 'success', 1302)], { runAttempt: 2 })]),
            /attempts of health-gates run 102 are incomplete/,
        ],
    ];

    for (const [mode, deliver] of modes) {
        it.each(refusals)(`refuses ${mode} delivery on %s before any remote write`, (_label, facts, message) => {
            const { port, calls, tracker } = fakePort({ gateProvenance: facts });

            expect(() => deliver(42, port, tracker)).toThrow(message);
            expect(calls).toContain('gate-provenance:42:head');
            expect(calls).not.toContain('add-receipt:42');
            expect(calls).not.toContain('merge:42:head');
            expect(calls.filter((call) => call.startsWith('receipt-authority:write'))).toHaveLength(0);
        });

        it.each([
            ['one clean health-gates run', clean],
            ['a draft-run failure followed by a non-draft success', gateProvenanceFor([draftFailure, greenRun])],
            ['a cancelled superseded run followed by a success', gateProvenanceFor([cancelledRun, greenRun])],
            [
                'a cancelled attempt whose other jobs only succeeded, skipped, or were cancelled, then a green run',
                gateProvenanceFor([
                    gateWorkflowRun(101, 'head', [
                        {
                            ...cancelledAttemptWith('cancelled'),
                            jobs: [
                                ...cancelledAttemptWith('cancelled').jobs,
                                { id: 1098, name: 'Validation / Types and contracts', conclusion: 'success' },
                                {
                                    id: 1099,
                                    name: 'Validation / Rust workspace and collaboration server',
                                    conclusion: 'skipped',
                                },
                            ],
                        },
                    ]),
                    greenRun,
                ]),
            ],
            [
                'a draft run whose jobs failed, then a green run',
                gateProvenanceFor([
                    gateWorkflowRun(100, 'head', [
                        {
                            ...gateAttempt(1, 'failure', 1002, 'skipped'),
                            jobs: [
                                ...gateAttempt(1, 'failure', 1002, 'skipped').jobs,
                                { id: 1000, name: 'Validation / Lint', conclusion: 'failure' },
                            ],
                        },
                    ]),
                    greenRun,
                ]),
            ],
            [
                'a run whose cancelled first attempt was re-run to green, judged on its latest attempt',
                gateProvenanceFor([
                    gateWorkflowRun(102, 'head', [
                        gateAttempt(1, 'cancelled', 1202, 'cancelled'),
                        gateAttempt(2, 'success', 1302),
                    ]),
                ]),
            ],
        ])(`delivers in ${mode} mode on %s`, (_label, facts) => {
            const { port, calls, tracker } = fakePort({ gateProvenance: facts });

            deliver(42, port, tracker);

            expect(calls).toContain('merge:42:head');
        });

        it(`re-proves Gate provenance at the final ${mode} validation`, () => {
            const retried = gateProvenanceFor([
                gateWorkflowRun(102, 'head', [gateAttempt(1, 'failure', 1202), gateAttempt(2, 'success', 1302)]),
            ]);
            const { port, calls, tracker } = fakePort({ gateProvenanceReads: [clean, retried] });

            expect(() => deliver(42, port, tracker)).toThrow(/attempt 1 of health-gates run 102 failed/);
            expect(calls.filter((call) => call === 'gate-provenance:42:head')).toHaveLength(2);
            expect(calls).not.toContain('merge:42:head');
        });
    }

    it('refuses when the Gate provenance read is unavailable', () => {
        const { port, calls, tracker } = fakePort({ gateProvenance: new Error('actions api offline') });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/actions api offline/);
        expect(calls).not.toContain('add-receipt:42');
        expect(calls).not.toContain('merge:42:head');
    });
});

describe('gating check names', () => {
    function workflow(...jobs: string[]): string {
        return ['name: Health gates', 'on:', '  pull_request:', 'jobs:', ...jobs].join('\n');
    }

    const decide = ['  decide:', '    name: Decide scope', '    runs-on: ubuntu-latest'].join('\n');
    /**
     * Declares no job name, so GitHub labels its check with the job id — and carries a step whose
     * own `name:` sits deeper, which is not the job's name however early it appears in the job.
     */
    const boundaries = [
        '  boundaries:',
        '    needs: decide',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        name: Checkout',
    ].join('\n');
    const dependencyReview = ['  dependency-review:', '    name: Dependency review', '    needs: decide'].join('\n');
    const nightly = ['  nightly-report:', '    name: Nightly failure report', '    needs: [decide, boundaries]'].join(
        '\n'
    );
    const gate = [
        '  gate:',
        '    name: Gate',
        '    # Comment lines and block scalars must not be read as needs.',
        '    needs:',
        '      - decide',
        '      - boundaries',
        '      - dependency-review',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - name: Require every job to have succeeded or been skipped',
        '        run: |',
        '          set -euo pipefail',
        '          printf ok',
    ].join('\n');

    /**
     * The name GitHub labels a check with is the job's `name:`, and its job id only when the job
     * declares none — which is how `boundaries` appears in the checks list.
     */
    it('maps every job the gate needs to the name GitHub labels its check with', async () => {
        const names = await gatingNamesFor(workflow(decide, boundaries, dependencyReview, nightly, gate));

        expect([...names].sort()).toEqual(['Decide scope', 'Dependency review', 'boundaries']);
    });

    /**
     * A job that reports on a schedule is not merge evidence, however loudly it is cancelled on a
     * superseded pull-request run.
     */
    it('leaves a job outside the gate needs out of the gating set', async () => {
        const names = await gatingNamesFor(workflow(decide, boundaries, dependencyReview, nightly, gate));

        expect(names.has('Nightly failure report')).toBe(false);
    });

    it('reads a gate that needs one job written inline', async () => {
        const inlineGate = ['  gate:', '    name: Gate', '    needs: dependency-review'].join('\n');

        expect([...(await gatingNamesFor(workflow(decide, dependencyReview, inlineGate)))]).toEqual([
            'Dependency review',
        ]);
    });

    function gateNeeding(jobId: string): string {
        return ['  gate:', '    name: Gate', `    needs: ${jobId}`].join('\n');
    }

    /**
     * A job id is workflow-controlled text, and GitHub accepts `__proto__` as one. The summary is
     * built into a map on the launcher side and rebuilt into another on this side, and on an object
     * literal that key moves the prototype instead of creating an own property — so the job is
     * dropped by `JSON.stringify`, while the gate's own lookup still answers from the prototype and
     * derives the id. The check GitHub reports is `Weird`, so a `Weird` cancelled with nothing
     * beside it would merge with no verdict on a job the gate needs.
     */
    it('derives the declared name of a job whose id is __proto__', async () => {
        const inherited = ['  __proto__:', '    name: Weird'].join('\n');

        expect([...(await gatingNamesFor(workflow(inherited, gateNeeding('__proto__'))))]).toEqual(['Weird']);
    });

    /**
     * These name members of `Object.prototype`, not jobs. A lookup that reaches the prototype answers
     * with a function rather than `undefined`, so the gate skips the refusal it owes a `needs` entry
     * the workflow never defines and labels a check after the function it found.
     */
    it.each(['toString', 'valueOf', 'constructor'])(
        'refuses a gate needing %s, which names an inherited member and no job',
        async (jobId) => {
            expect(await refusalFor(workflow(decide, gateNeeding(jobId)))).toBe(
                `Error: the gate job in ${WORKFLOW_PATH} needs ${jobId}, which no job in that workflow defines`
            );
        }
    );

    /**
     * `.inf` and `.nan` are YAML floats, and JSON carries neither: `JSON.stringify` writes both as
     * `null`, which the gate reads as "declares no name" and answers with the job id — the one thing
     * a name that is not text must never resolve to. `42` refused already, so a fix that only reached
     * the shapes JSON happens to survive would leave these two silently wrong.
     */
    it.each(['.inf', '.nan', '42'])('refuses a gated job whose name is the non-text scalar %s', async (scalar) => {
        const source = workflow(['  lint:', `    name: ${scalar}`].join('\n'), gateNeeding('lint'));

        expect(await refusalFor(source)).toBe(
            `Error: the lint job in ${WORKFLOW_PATH} declares a name that is not text, ` +
                'which cannot be the name GitHub reports'
        );
    });

    /**
     * Every shape here is legal YAML that GitHub accepts, and every one of them used to refuse — or,
     * worse, resolve to something GitHub never reports — because a line-oriented reader cannot see
     * what a parser sees. Three consecutive review rounds each closed one of these and left the next
     * open, which is why the parse now belongs to the `yaml` package.
     *
     * Each case asserts the derived name against `parserCheckName`, which reads the same source with
     * that package independently. Pinning the literal too would only restate the derivation.
     */
    it.each([
        { label: 'a name field indented three spaces', job: ['  lint:', '   name: Lint'], expected: 'Lint' },
        { label: 'a name field indented five spaces', job: ['  lint:', '     name: Lint'], expected: 'Lint' },
        { label: 'a name field indented six spaces', job: ['  lint:', '      name: Lint'], expected: 'Lint' },
        {
            label: 'a name ending at a tab-separated comment',
            job: ['  lint:', '    name: Lint\t# only lints'],
            expected: 'Lint',
        },
        {
            label: 'a name ending at a space-separated comment',
            job: ['  lint:', '    name: Lint # the fast lane'],
            expected: 'Lint',
        },
        {
            label: 'a plain name continued onto the next line',
            job: ['  lint:', '    name: Types and', '      contracts'],
            expected: 'Types and contracts',
        },
        {
            label: 'a double-quoted name continued onto the next line',
            job: ['  lint:', '    name: "Types and', '      contracts"'],
            expected: 'Types and contracts',
        },
        { label: 'a name key with space before its colon', job: ['  lint:', '    name : Lint'], expected: 'Lint' },
        { label: 'a double-quoted name key', job: ['  lint:', '    "name": Lint'], expected: 'Lint' },
        { label: 'a single-quoted name key', job: ['  lint:', "    'name': Lint"], expected: 'Lint' },
        { label: 'an anchored name', job: ['  lint:', '    name: &fast Lint'], expected: 'Lint' },
        { label: 'a tagged name', job: ['  lint:', '    name: !!str Lint'], expected: 'Lint' },
        { label: 'a folded block name', job: ['  lint:', '    name: >-', '      Lint'], expected: 'Lint' },
        { label: 'a literal block name', job: ['  lint:', '    name: |-', '      Lint'], expected: 'Lint' },
        {
            label: 'a double-quoted name carrying an escape',
            job: ['  lint:', '    name: "Lint \\"fast\\""'],
            expected: 'Lint "fast"',
        },
        {
            label: 'a single-quoted name doubling its apostrophe',
            job: ['  lint:', "    name: 'Lint''s pass'"],
            expected: "Lint's pass",
        },
        { label: 'a name that is only a comment', job: ['  lint:', '    name: # the fast lane'], expected: 'lint' },
        { label: 'a name declared empty', job: ['  lint:', '    name:'], expected: 'lint' },
        { label: 'no name at all', job: ['  lint:', '    runs-on: ubuntu-latest'], expected: 'lint' },
    ])('resolves $label to the name the yaml package produces', async ({ job, expected }) => {
        const source = workflow(job.join('\n'), gateNeeding('lint'));

        expect([...(await gatingNamesFor(source))]).toEqual([parserCheckName(source, 'lint')]);
        expect([...(await gatingNamesFor(source))]).toEqual([expected]);
    });

    /**
     * An alias resolves against an anchor declared elsewhere in the document, which no reader that
     * looks at one line at a time can do. GitHub reports the anchored value.
     */
    it('resolves an aliased name to the name the yaml package produces', async () => {
        const source = workflow(
            ['  decide:', '    name: &fast Lint'].join('\n'),
            ['  lint:', '    name: *fast'].join('\n'),
            gateNeeding('lint')
        );

        expect([...(await gatingNamesFor(source))]).toEqual([parserCheckName(source, 'lint')]);
        expect([...(await gatingNamesFor(source))]).toEqual(['Lint']);
    });

    /**
     * A block sequence may sit at its key's own indent. This used to refuse with `needs no job`,
     * which was simply false — the gate needed three.
     */
    it('reads a needs block sequence written at the key own indent', async () => {
        const ownIndentGate = [
            '  gate:',
            '    name: Gate',
            '    needs:',
            '    - decide',
            '    - dependency-review',
        ].join('\n');

        expect([...(await gatingNamesFor(workflow(decide, dependencyReview, ownIndentGate)))].sort()).toEqual([
            'Decide scope',
            'Dependency review',
        ]);
    });

    /**
     * A trailing comment on a job-id line used to refuse with the generic "cannot read the jobs in",
     * which pointed nowhere near its cause. It is an ordinary comment and resolves.
     */
    it('reads a job whose id line carries a trailing comment', async () => {
        const source = workflow(['  lint: # the fast lane', '    name: Lint'].join('\n'), gateNeeding('lint'));

        expect([...(await gatingNamesFor(source))]).toEqual(['Lint']);
    });

    /**
     * `jobs:` is not the last block in this workflow, and a top-level key that follows it is not a
     * job however it is spelled.
     */
    it('reads only the jobs block when another top-level key follows it', async () => {
        const source = [
            workflow(decide, boundaries, dependencyReview, nightly, gate),
            'permissions:',
            '  contents: read',
        ].join('\n');

        expect([...(await gatingNamesFor(source))].sort()).toEqual(['Decide scope', 'Dependency review', 'boundaries']);
    });

    /**
     * `unit` and `e2e` are one line away from joining the gate, and GitHub reports one check per
     * shard with the expression substituted. The gating set is those four names and nothing else:
     * a name too many matches nothing on the head and tolerates the cancellation it was added to
     * catch, so the whole set is asserted rather than its membership. Recorded as issue #2924.
     */
    it('expands a matrix job into the check name GitHub reports for each shard', async () => {
        const unit = [
            '  unit:',
            '    name: Unit suite ${{ matrix.shard }}/4',
            '    strategy:',
            '      matrix:',
            '        shard: [1, 2, 3, 4]',
        ].join('\n');

        const names = await gatingNamesFor(workflow(unit, gateNeeding('unit')));

        expect(names).toEqual(new Set(['Unit suite 1/4', 'Unit suite 2/4', 'Unit suite 3/4', 'Unit suite 4/4']));
        expect(names.size).toBe(4);
    });

    /** An excluded combination is a job GitHub never runs, so no check ever reports under its name. */
    it('leaves an excluded combination out of the gating set', async () => {
        const test = [
            '  test:',
            '    name: Test ${{ matrix.os }} ${{matrix.node}}',
            '    strategy:',
            '      matrix:',
            '        os: [ubuntu, macos]',
            '        node: [20, 22]',
            '        exclude:',
            '          - os: macos',
            '            node: 20',
        ].join('\n');

        expect(await gatingNamesFor(workflow(test, gateNeeding('test')))).toEqual(
            new Set(['Test ubuntu 20', 'Test ubuntu 22', 'Test macos 22'])
        );
    });

    /**
     * An include entry naming an axis value the matrix never declared is a job of its own, so the
     * gate owes it a name.
     */
    it('adds a combination for an include entry naming an axis value the matrix does not declare', async () => {
        const build = [
            '  build:',
            '    name: Build ${{ matrix.os }}',
            '    strategy:',
            '      matrix:',
            '        os: [ubuntu]',
            '        include:',
            '          - os: windows',
        ].join('\n');

        expect(await gatingNamesFor(workflow(build, gateNeeding('build')))).toEqual(
            new Set(['Build ubuntu', 'Build windows'])
        );
    });

    /**
     * An include entry that matches a combination adds its keys to that job rather than adding a
     * job, so the set stays the size the axes produced.
     */
    it('adds keys rather than a combination for an include entry a declared combination matches', async () => {
        const build = [
            '  build:',
            '    name: Build ${{ matrix.os }}',
            '    strategy:',
            '      matrix:',
            '        os: [ubuntu, macos]',
            '        include:',
            '          - os: ubuntu',
            '            experimental: true',
        ].join('\n');

        expect(await gatingNamesFor(workflow(build, gateNeeding('build')))).toEqual(
            new Set(['Build ubuntu', 'Build macos'])
        );
    });

    /**
     * The first three include entries of the example on GitHub's "Running variations of jobs in a
     * workflow": an entry with no axis key reaches every combination, a later entry overwrites what
     * an earlier one added, and an axis key filters which combinations an entry reaches.
     */
    it('applies the documented include entries to the combinations their axis keys match', async () => {
        const example = [
            '  example:',
            '    name: Example ${{ matrix.fruit }} ${{ matrix.animal }} ${{ matrix.color }}',
            '    strategy:',
            '      matrix:',
            '        fruit: [apple, pear]',
            '        animal: [cat, dog]',
            '        include:',
            '          - color: green',
            '          - color: pink',
            '            animal: cat',
            '          - fruit: apple',
            '            shape: circle',
        ].join('\n');

        expect(await gatingNamesFor(workflow(example, gateNeeding('example')))).toEqual(
            new Set([
                'Example apple cat pink',
                'Example apple dog green',
                'Example pear cat pink',
                'Example pear dog green',
            ])
        );
    });

    /**
     * The last two include entries of that same example. `banana` matches no combination the axes
     * produced, so each entry is a job of its own and the second never merges into the first — which
     * is observable here as two jobs reporting under one name. Merging them would leave two distinct
     * names and no refusal at all.
     */
    it('keeps two include entries naming an undeclared axis value as two matrix jobs', async () => {
        const example = [
            '  example:',
            '    name: Example ${{ matrix.fruit }}',
            '    strategy:',
            '      matrix:',
            '        fruit: [apple]',
            '        animal: [cat]',
            '        include:',
            '          - fruit: banana',
            '          - fruit: banana',
            '            animal: cat',
        ].join('\n');

        expect(await refusalFor(workflow(example, gateNeeding('example')))).toBe(
            `Error: the example job in ${WORKFLOW_PATH} gives more than one matrix job the check name ` +
                'Example banana, which GitHub reports as one check name this gate cannot tell apart'
        );
    });

    /**
     * A reusable workflow reports one check per inner job, named `<caller name> / <inner name>`.
     * The gate derives exactly those names through the called file the launcher carried — which is
     * how the validation lane's legs stay in the gating set — and refuses every shape in which they
     * are not derivable, because a name that matches nothing tolerates every real cancellation.
     */
    const releaseCall = ['  release:', '    name: Release', '    uses: ./.github/workflows/release.yml'].join('\n');
    const releaseWorkflow = [
        'name: Release train',
        'jobs:',
        '  build:',
        '    name: Build',
        '  publish:',
        '    name: Publish',
    ].join('\n');

    it('derives one check per inner job through a gated reusable call', async () => {
        const names = await gatingNamesFor(workflow(releaseCall, gateNeeding('release')), {
            './.github/workflows/release.yml': releaseWorkflow,
        });

        expect([...names].sort()).toEqual(['Release / Build', 'Release / Publish']);
        expect([
            ...parserGatingCheckNames(workflow(releaseCall, gateNeeding('release')), {
                './.github/workflows/release.yml': releaseWorkflow,
            }),
        ]).toEqual([...names]);
    });

    /**
     * Inside a called workflow the matrix values are declared in the same file, so the same exact
     * expansion the gate applies to a direct job's matrix produces the called lane's per-shard
     * names here.
     */
    it('expands a called workflow matrix into the names GitHub reports per shard', async () => {
        const matrixCalled = [
            'name: Validation',
            'jobs:',
            '  unit:',
            '    name: Unit suite ${{ matrix.shard }}/4',
            '    strategy:',
            '      matrix:',
            '        shard: [1, 2, 3, 4]',
        ].join('\n');

        const names = await gatingNamesFor(workflow(releaseCall, gateNeeding('release')), {
            './.github/workflows/release.yml': matrixCalled,
        });

        expect([...names].sort()).toEqual([
            'Release / Unit suite 1/4',
            'Release / Unit suite 2/4',
            'Release / Unit suite 3/4',
            'Release / Unit suite 4/4',
        ]);
    });

    /**
     * `String.replace` reads `$` patterns out of a replacement string, so a matrix value carrying
     * one must be substituted with a replacement function: GitHub mints `Unit a$$b` literally, and
     * a derivation that collapses it to `Unit a$b` names a check that never exists.
     */
    it('substitutes a dollar-carrying matrix value literally', async () => {
        const dollarCalled = [
            'name: Validation',
            'jobs:',
            '  unit:',
            '    name: Unit ${{ matrix.shard }}',
            '    strategy:',
            '      matrix:',
            '        shard: [a$$b]',
        ].join('\n');

        const names = await gatingNamesFor(workflow(releaseCall, gateNeeding('release')), {
            './.github/workflows/release.yml': dollarCalled,
        });

        expect([...names]).toEqual(['Release / Unit a$$b']);
    });

    /**
     * An include entry naming a shard the axes never declared is a job of its own inside the called
     * workflow too, so the gate owes it a name — the same exact expansion a direct job's matrix gets.
     */
    it('expands a called workflow matrix include into the added shard name', async () => {
        const includedCalled = [
            'name: Validation',
            'jobs:',
            '  unit:',
            '    name: Unit suite ${{ matrix.shard }}/4',
            '    strategy:',
            '      matrix:',
            '        shard: [1, 2]',
            '        include:',
            '          - shard: 5',
        ].join('\n');

        const names = await gatingNamesFor(workflow(releaseCall, gateNeeding('release')), {
            './.github/workflows/release.yml': includedCalled,
        });

        expect([...names].sort()).toEqual([
            'Release / Unit suite 1/4',
            'Release / Unit suite 2/4',
            'Release / Unit suite 5/4',
        ]);
    });

    it.each<{ label: string; call: string; called: Record<string, string>; message: string }>([
        {
            label: 'a reusable call the launcher did not carry',
            call: ['  release:', '    name: Release', '    uses: octo/flows/.github/workflows/release.yml@main'].join(
                '\n'
            ),
            called: {},
            message:
                `Error: the release job in ${WORKFLOW_PATH} calls octo/flows/.github/workflows/release.yml@main, ` +
                'which the launcher did not carry, so no check can be proven to gate the merge',
        },
        {
            label: 'a caller whose check name carries an expression',
            call: [
                '  release:',
                '    name: Release ${{ github.event_name }}',
                '    uses: ./.github/workflows/release.yml',
            ].join('\n'),
            called: { './.github/workflows/release.yml': releaseWorkflow },
            message:
                `Error: the release job in ${WORKFLOW_PATH} names its check Release \${{ github.event_name }}, ` +
                'which GitHub substitutes before reporting it',
        },
        {
            label: 'a called workflow the pinned commit does not carry',
            call: releaseCall,
            called: {},
            message:
                `Error: cannot read ./.github/workflows/release.yml to determine which checks gate the merge: ` +
                'it cannot be read at the pinned commit: no called-workflow fixture for ./.github/workflows/release.yml',
        },
        {
            label: 'a called workflow that declares no jobs',
            call: releaseCall,
            called: { './.github/workflows/release.yml': 'name: Empty\non:\n  workflow_call:\n' },
            message:
                `Error: cannot read ./.github/workflows/release.yml to determine which checks gate the merge: ` +
                'it declares no jobs mapping',
        },
        {
            label: 'a called workflow that is not valid YAML',
            call: releaseCall,
            called: {
                './.github/workflows/release.yml': ['name: Broken', 'jobs:', '  build:', '   - "unterminated'].join(
                    '\n'
                ),
            },
            message:
                `Error: cannot read ./.github/workflows/release.yml to determine which checks gate the merge: ` +
                'it is not valid YAML: Missing closing "quote at line 4, column 19:\n\n   - "unterminated\n                  ^\n',
        },
        {
            label: 'a called workflow whose jobs mapping is empty',
            call: releaseCall,
            called: { './.github/workflows/release.yml': 'name: Empty\njobs: {}\n' },
            message:
                `Error: the release job in ${WORKFLOW_PATH} calls ./.github/workflows/release.yml, ` +
                'which declares no jobs, so no check can be proven to gate the merge',
        },
        {
            label: 'a nested reusable call inside the called workflow',
            call: releaseCall,
            called: {
                './.github/workflows/release.yml': [
                    'name: Nested',
                    'jobs:',
                    '  inner:',
                    '    uses: ./.github/workflows/inner.yml',
                ].join('\n'),
            },
            message:
                'Error: the inner job in ./.github/workflows/release.yml calls a nested reusable workflow, ' +
                'whose check names this gate does not derive',
        },
        {
            label: 'a non-matrix expression in an inner check name',
            call: releaseCall,
            called: {
                './.github/workflows/release.yml': [
                    'name: Eventful',
                    'jobs:',
                    '  build:',
                    '    name: Build ${{ github.event_name }}',
                ].join('\n'),
            },
            message:
                'Error: the build job in ./.github/workflows/release.yml names its check Build ${{ github.event_name }}, ' +
                'which GitHub substitutes per matrix job before reporting it',
        },
        {
            label: 'a matrix reference mixed with another expression',
            call: releaseCall,
            called: {
                './.github/workflows/release.yml': [
                    'name: Mixed',
                    'jobs:',
                    '  unit:',
                    '    name: Unit suite ${{ matrix.shard }}/4 (${{ github.event_name }})',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1, 2]',
                ].join('\n'),
            },
            message:
                'Error: the unit job in ./.github/workflows/release.yml names its check ' +
                'Unit suite ${{ matrix.shard }}/4 (${{ github.event_name }}), ' +
                'which GitHub substitutes per matrix job before reporting it',
        },
        {
            label: 'an expression-valued matrix entry',
            call: releaseCall,
            called: {
                './.github/workflows/release.yml': [
                    'name: Valued',
                    'jobs:',
                    '  unit:',
                    '    name: Unit suite ${{ matrix.shard }}/4',
                    '    strategy:',
                    '      matrix:',
                    "        shard: [1, '${{ matrix.shard }}']",
                ].join('\n'),
            },
            message:
                'Error: the unit job in ./.github/workflows/release.yml declares matrix shard as something other than ' +
                'a list of plain values, so the names GitHub reports for its jobs cannot be derived from the workflow',
        },
    ])('refuses $label', async ({ call, called, message }) => {
        expect(await refusalFor(workflow(call, gateNeeding('release')), called)).toBe(message);
    });

    it.each([
        {
            label: 'a jobs block that is a sequence rather than a mapping of job ids',
            source: workflow('  - decide', '  - gate'),
            message: `Error: cannot read ${WORKFLOW_PATH} to determine which checks gate the merge: it declares no jobs mapping`,
        },
        {
            label: 'a workflow with no gate job',
            source: workflow(decide, boundaries, dependencyReview, nightly),
            message: `Error: ${WORKFLOW_PATH} declares no gate job, so no check can be proven to gate the merge`,
        },
        {
            label: 'a gate job that needs nothing',
            source: workflow(decide, ['  gate:', '    name: Gate', '    runs-on: ubuntu-latest'].join('\n')),
            message: `Error: the gate job in ${WORKFLOW_PATH} needs no job, so no check can be proven to gate the merge`,
        },
        {
            label: 'a gate job whose needs list is empty',
            source: workflow(decide, ['  gate:', '    name: Gate', '    needs: []'].join('\n')),
            message: `Error: the gate job in ${WORKFLOW_PATH} needs no job, so no check can be proven to gate the merge`,
        },
        {
            label: 'a gate job whose needs entry is not a job id',
            source: workflow(decide, ['  gate:', '    name: Gate', '    needs: [decide, 7]'].join('\n')),
            message:
                `Error: the gate job in ${WORKFLOW_PATH} needs an entry that is not a job id, ` +
                'so no check can be proven to gate the merge',
        },
        {
            label: 'a gate job needing a job the workflow does not define',
            source: workflow(decide, ['  gate:', '    name: Gate', '    needs:', '      - typo'].join('\n')),
            message: `Error: the gate job in ${WORKFLOW_PATH} needs typo, which no job in that workflow defines`,
        },
        {
            label: 'a gated job whose name is not text',
            source: workflow(['  lint:', '    name: [Lint, Fast]'].join('\n'), gateNeeding('lint')),
            message:
                `Error: the lint job in ${WORKFLOW_PATH} declares a name that is not text, ` +
                'which cannot be the name GitHub reports',
        },
        {
            label: 'a gated job whose matrix GitHub builds at run time',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares its matrix as the expression ` +
                '${{ fromJSON(needs.plan.outputs.matrix) }}, so the names GitHub reports for its jobs ' +
                'cannot be derived from the workflow',
        },
        {
            label: 'a gated job whose matrix is not a mapping of variations',
            source: workflow(
                ['  shard:', '    name: Suite', '    strategy:', '      matrix: [1, 2]'].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares its matrix as something other than ` +
                'a mapping of variations, so the names GitHub reports for its jobs cannot be derived from the workflow',
        },
        {
            label: 'a gated job whose strategy is not a mapping',
            source: workflow(['  shard:', '    name: Suite', '    strategy: 4'].join('\n'), gateNeeding('shard')),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares a strategy that is not a mapping, ` +
                'so the names GitHub reports for its jobs cannot be derived from the workflow',
        },
        {
            label: 'a gated job whose matrix axis is not a list of plain values',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard:',
                    '          from: 1',
                    '          to: 4',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares matrix shard as something other than ` +
                'a list of plain values, so the names GitHub reports for its jobs cannot be derived from the workflow',
        },
        {
            label: 'a gated job whose matrix axis value is itself an expression',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: ["${{ github.run_id }}"]',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares matrix shard as something other than ` +
                'a list of plain values, so the names GitHub reports for its jobs cannot be derived from the workflow',
        },
        {
            label: 'a gated job whose include is not a list of variations',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1]',
                    '        include: 7',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares matrix include as something other than ` +
                'a list of plain values, so the names GitHub reports for its jobs cannot be derived from the workflow',
        },
        {
            label: 'a gated job excluding a matrix key it does not declare',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1, 2]',
                    '        exclude:',
                    '          - os: macos',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} excludes matrix os, which its matrix does not declare, ` +
                'so which jobs GitHub runs cannot be derived from the workflow',
        },
        {
            label: 'a gated job whose matrix excludes every combination it declares',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1]',
                    '        exclude:',
                    '          - shard: 1',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} declares a matrix that runs no job, ` +
                'so no check of that job can be proven to gate the merge',
        },
        {
            label: 'a gated matrix job whose name carries an expression that is not a matrix value',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}/${{ github.run_id }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1]',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} names its check ` +
                'Suite ${{ matrix.shard }}/${{ github.run_id }}, ' +
                'which GitHub substitutes per matrix job before reporting it',
        },
        {
            label: 'a gated matrix job naming a matrix key its matrix does not declare',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.missing }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1]',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} names its check with matrix.missing, ` +
                'which its matrix does not declare for every job it runs',
        },
        {
            label: 'a gated matrix job whose name distinguishes no shard',
            source: workflow(
                ['  shard:', '    name: Unit', '    strategy:', '      matrix:', '        shard: [1, 2]'].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} gives more than one matrix job the check name Unit, ` +
                'which GitHub reports as one check name this gate cannot tell apart',
        },
        {
            label: 'a gated matrix job that declares no name',
            source: workflow(
                ['  target:', '    strategy:', '      matrix:', '        os: [ubuntu]'].join('\n'),
                gateNeeding('target')
            ),
            message:
                `Error: the target job in ${WORKFLOW_PATH} declares a matrix and no name, ` +
                'so GitHub labels its checks with values this gate does not render',
        },
        {
            label: 'a gated matrix job whose name is declared empty',
            source: workflow(
                ['  target:', "    name: ''", '    strategy:', '      matrix:', '        os: [ubuntu]'].join('\n'),
                gateNeeding('target')
            ),
            message:
                `Error: the target job in ${WORKFLOW_PATH} declares a matrix and no name, ` +
                'so GitHub labels its checks with values this gate does not render',
        },
        {
            label: 'a gated matrix job whose name is declared null',
            source: workflow(
                ['  target:', '    name: ~', '    strategy:', '      matrix:', '        os: [ubuntu]'].join('\n'),
                gateNeeding('target')
            ),
            message:
                `Error: the target job in ${WORKFLOW_PATH} declares a matrix and no name, ` +
                'so GitHub labels its checks with values this gate does not render',
        },
        {
            label: 'a gated matrix job running several combinations under no name',
            source: workflow(
                ['  target:', '    strategy:', '      matrix:', '        os: [ubuntu, macos]'].join('\n'),
                gateNeeding('target')
            ),
            message:
                `Error: the target job in ${WORKFLOW_PATH} declares a matrix and no name, ` +
                'so GitHub labels its checks with values this gate does not render',
        },
        {
            label: 'a gated matrix job whose shards render one name',
            source: workflow(
                [
                    '  shard:',
                    '    name: Suite ${{ matrix.shard }}',
                    '    strategy:',
                    '      matrix:',
                    '        shard: [1, "1"]',
                ].join('\n'),
                gateNeeding('shard')
            ),
            message:
                `Error: the shard job in ${WORKFLOW_PATH} gives more than one matrix job the check name Suite 1, ` +
                'which GitHub reports as one check name this gate cannot tell apart',
        },
    ])('refuses $label', async ({ source, message }) => {
        expect(await refusalFor(source)).toBe(message);
    });

    const UNLAUNCHED_GATE_REFUSAL =
        'Error: deliver must run through the protected primary checkout launcher, which passes ' +
        `SOURDAW_TRUSTED_GATE_WORKFLOW from ${WORKFLOW_PATH} at the pinned origin/main commit`;

    /**
     * The launcher parses the workflow at the pinned commit and hands the summary across; nothing in
     * the snapshot can read a workflow for itself. A `deliver` that never came through the launcher
     * therefore cannot say which checks decide the merge, and refuses rather than tolerating every
     * cancellation on the head.
     */
    it.each([
        { label: 'no gating workflow from the launcher', env: {} },
        { label: 'an empty gating workflow', env: { SOURDAW_TRUSTED_GATE_WORKFLOW: '' } },
    ])('refuses $label', ({ env }) => {
        let thrown: unknown;
        try {
            readGateRequiredCheckNames(env);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(UNLAUNCHED_GATE_REFUSAL);
    });

    it('derives the gating set from the workflow summary the launcher passed', async () => {
        const names = readGateRequiredCheckNames({
            SOURDAW_TRUSTED_GATE_WORKFLOW: JSON.stringify(
                await summarizeGateWorkflow(workflow(decide, boundaries, dependencyReview, nightly, gate), parse)
            ),
        });

        expect([...names].sort()).toEqual(['Decide scope', 'Dependency review', 'boundaries']);
    });

    /**
     * The summary crosses a process boundary as JSON, so the gate reads it as untrusted text. A
     * value it cannot read is not a gating set, and merging on one would be merging on nothing.
     */
    it.each([
        {
            label: 'a summary that is not JSON',
            serialized: '{',
            expected: `${WORKFLOW_PATH} to determine which checks gate the merge: SOURDAW_TRUSTED_GATE_WORKFLOW is not JSON:`,
        },
        {
            label: 'a summary that is not an object',
            serialized: '["gate"]',
            expected: 'SOURDAW_TRUSTED_GATE_WORKFLOW is not a workflow summary',
        },
        {
            label: 'a summary carrying no jobs mapping',
            serialized: '{"jobs":"gate"}',
            expected: 'SOURDAW_TRUSTED_GATE_WORKFLOW carries no jobs mapping',
        },
        {
            label: 'a summary whose job is not a mapping',
            serialized: '{"jobs":{"gate":"needed"}}',
            expected: 'the gate job is not a mapping',
        },
    ])('refuses $label', ({ serialized, expected }) => {
        let thrown: unknown;
        try {
            gateRequiredCheckNames(serialized);
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toContain(expected);
    });

    /**
     * The launcher carries a workflow it could not parse across as a reason rather than throwing, so
     * the refusal is worded and owned here. Both arms name what was wrong with the file.
     */
    it.each([
        {
            label: 'a workflow that is not valid YAML',
            source: 'jobs:\n  gate:\n   - "unterminated',
            reason: 'not valid YAML',
        },
        {
            label: 'a workflow declaring no jobs mapping',
            source: 'name: Health gates\non:\n  pull_request:\n',
            reason: 'it declares no jobs mapping',
        },
    ])('refuses $label', async ({ source, reason }) => {
        expect(await refusalFor(source)).toContain(
            `cannot read ${WORKFLOW_PATH} to determine which checks gate the merge:`
        );
        expect(await refusalFor(source)).toContain(reason);
    });

    /**
     * The dormant required-mode reader still derives the same static check names as an independent
     * YAML parse. The live workflow is derived in its own case below.
     */
    it('derives the same static gating set as the yaml package does', async () => {
        const expected = parserGatingCheckNames(STATIC_REQUIRED_WORKFLOW_SOURCE, STATIC_CALLED_SOURCES);

        expect([...(await gatingNamesFor(STATIC_REQUIRED_WORKFLOW_SOURCE, STATIC_CALLED_SOURCES))].sort()).toEqual(
            [...expected].sort()
        );
        expect(expected.length).toBeGreaterThan(0);
    });

    it('refuses to invent check names for the live affected-unit runtime matrix', async () => {
        expect(await refusalFor(LIVE_WORKFLOW_SOURCE, LIVE_CALLED_SOURCES)).toBe(
            'Error: the affected-unit job in ./.github/workflows/validation.yml declares matrix shard as ' +
                'something other than a list of plain values, so the names GitHub reports for its jobs ' +
                'cannot be derived from the workflow'
        );
    });

    it('declares no end-to-end check in the live gating workflows', () => {
        const declaredNames = [LIVE_WORKFLOW_SOURCE, VALIDATION_WORKFLOW_SOURCE].flatMap((source) => {
            const workflow = plainRecord(parse(source));
            const jobs = plainRecord(workflow?.jobs);
            if (jobs === undefined) {
                throw new Error('live gating workflow declares no jobs mapping');
            }

            return Object.entries(jobs).map(([jobId, rawJob]) => {
                const job = plainRecord(rawJob);
                return typeof job?.name === 'string' && job.name !== '' ? job.name : jobId;
            });
        });

        expect(declaredNames.length).toBeGreaterThan(0);
        expect(declaredNames.filter((name) => /end-to-end|e2e|playwright/i.test(name))).toEqual([]);
    });

    /**
     * The rollup on PR #2795 carried exactly two names cancelled with no success beside them: the
     * dependency scan, which `Gate` needs — now reporting through the lane as
     * `Validation / Dependency review` — and `Nightly failure report`, which it does not.
     */
    it('gates on the dependency scan and not on the nightly report in this repository', async () => {
        const names = await gatingNamesFor(STATIC_REQUIRED_WORKFLOW_SOURCE, STATIC_CALLED_SOURCES);

        expect(names.has('Validation / Dependency review')).toBe(true);
        expect(names.has('Nightly failure report')).toBe(false);
    });
});

describe('manual delivery evidence', () => {
    const head = 'b'.repeat(40);
    const report = manualReportFixture(head);

    it.each([
        ['missing', undefined, /requires --manual-test-report/],
        ['stale', manualReportFixture('c'.repeat(40)), /different head/],
    ] as const)(
        'refuses a %s report before releasing stale authority or admitting a lint measurement',
        (_name, evidence, expectedMessage) => {
            const closes = relationshipBody('Closes #2372');
            const previousHead = 'd'.repeat(40);
            const retainedAuthority = {
                phase: 'prepared',
                receiptId: 'IC_previous_head',
                receiptBody: visibleDeliveryReceiptBody(42, previousHead, closes, 2372, 'successful'),
                postMergeValidation: persistedPostMergeValidation(previousHead, closes, 2372),
            } satisfies PersistedDeliveryReceiptAuthority;
            const { port, calls, receipts, tracker, lintLedgerReads, persistedReceiptAuthority } = fakePort({
                primary: [pullRequest({ headRefOid: head, body: closes })],
                persistedReceiptAuthority: retainedAuthority,
            });

            let refusal: unknown;
            try {
                deliverPullRequestWithTracker(42, port, tracker, undefined, evidence);
            } catch (error) {
                refusal = error;
            }

            expect({
                lintLedgerReads,
                authorityMutations: calls.filter(
                    (call) => call.startsWith('receipt-authority:write:') || call.startsWith('receipt-authority:clear:')
                ),
            }).toEqual({ lintLedgerReads: [], authorityMutations: [] });
            expect(persistedReceiptAuthority()).toEqual(retainedAuthority);
            expect(receipts).toEqual([]);
            expect(calls).not.toContain(`merge:42:${head}`);
            expect(refusal).toBeInstanceOf(Error);
            expect(refusal).toMatchObject({ message: expect.stringMatching(expectedMessage) });
        }
    );

    it('writes the report before merging, reuses it on retry, and refuses changed evidence', () => {
        const snapshot = pullRequest({ headRefOid: head });
        const { port, calls, receipts, tracker } = fakePort({ primary: Array.from({ length: 5 }, () => snapshot) });
        const merge = port.merge;
        port.merge = () => {
            throw new Error('merge transport unavailable');
        };
        const deliver = (evidence: ManualTestReport) =>
            deliverPullRequestWithTracker(42, port, tracker, undefined, evidence);

        expect(() => deliver(report)).toThrow('merge transport unavailable');
        expect(receipts).toHaveLength(1);
        const originalBody = receipts[0]?.body ?? '';
        expect(originalBody).toContain('### Manual test report');
        expect(originalBody).toContain('- Replay a saved clip — The clip played once at the loop seam');
        expect(originalBody).toContain(
            '- Record physical input — Did not test because this machine has no input device'
        );
        expect(originalBody).not.toContain('- Tested Replay a saved clip');
        expect(originalBody).not.toContain('- Untested Record physical input');
        expect(parseDeliveryReceipt(originalBody)?.schemaVersion).toBe(4);
        expect(parseDeliveryReceipt(originalBody)?.manualTestReport).toEqual(report);

        const changed = {
            ...report,
            untested: [{ behavior: 'Record physical input', reason: 'The audio device was unavailable' }],
        };
        expect(() => deliver(changed)).toThrow(/receipt changed|report differs/);
        expect(receipts).toHaveLength(1);

        port.merge = (...args) => {
            expect(receipts.map(({ body }) => body)).toEqual([originalBody]);
            merge(...args);
        };
        deliver(report);
        expect(calls).toContain(`merge:42:${head}`);
        expect(calls.filter((call) => call === 'add-receipt:42')).toHaveLength(1);
    });
});

describe('delivery CLI', () => {
    it('parses one pull-request number', () => {
        expect(parseCliArgs(['42'])).toEqual({ number: 42, help: false });
    });

    it('accepts a bounded exact-head manual report supplied as JSON', () => {
        const report = {
            head: 'a'.repeat(40),
            tested: [
                { action: 'Replay a saved clip', observed: 'The clip plays once at the loop seam', outcome: 'passed' },
            ],
            untested: [{ behavior: 'Record physical input', reason: 'This machine has no input device' }],
        };
        expect(parseCliArgs(['42', '--manual-test-report', JSON.stringify(report)])).toEqual({
            number: 42,
            help: false,
            manualTestReport: report,
        });
    });

    it.each([
        [
            'short head',
            { ...manualReportFixture('a'.repeat(40)), head: 'a'.repeat(12) },
            /full lowercase reviewed head SHA/,
        ],
        ['no evidence', { head: 'a'.repeat(40), tested: [], untested: [] }, /at least one/],
        [
            'failed check',
            {
                ...manualReportFixture('a'.repeat(40)),
                tested: [{ action: 'Replay a saved clip', observed: 'The clip stayed silent', outcome: 'failed' }],
            },
            /failed or invalid outcome/,
        ],
        [
            'blank reason',
            { head: 'a'.repeat(40), tested: [], untested: [{ behavior: 'Record input', reason: ' ' }] },
            /blank/,
        ],
        [
            'credential in observed result',
            {
                ...manualReportFixture('a'.repeat(40)),
                tested: [{ action: 'Print result', observed: ['gh', 'p_', 'synthetic'].join(''), outcome: 'passed' }],
            },
            /contains a GitHub token/,
        ],
    ] as const)('rejects a malformed manual report with %s', (_name, report, error) => {
        expect(() => parseCliArgs(['42', '--manual-test-report', JSON.stringify(report)])).toThrow(error);
    });

    it('refuses a repeated outcome that would hide a failed check', () => {
        const report = JSON.stringify(manualReportFixture('a'.repeat(40))).replace(
            '"outcome":"passed"',
            '"outcome":"failed","outcome":"passed"'
        );
        expect(() => parseCliArgs(['42', '--manual-test-report', report])).toThrow(/unique keys/);
    });

    it('accepts a report that gives a concrete reason all checks were unavailable', () => {
        const report = {
            head: 'a'.repeat(40),
            tested: [],
            untested: [{ behavior: 'Record physical input', reason: 'This machine has no audio input device' }],
        };
        expect(parseCliArgs(['42', '--manual-test-report', JSON.stringify(report)]).manualTestReport).toEqual(report);
    });

    it('parses the exact retained-lock recovery route', () => {
        expect(parseCliArgs(['--recover-lock', '3344', '--owner', '9f9c875746e69d6282e4233b32dfb1d07f418724'])).toEqual(
            {
                help: false,
                recoverLockArgs: ['3344', '--owner', '9f9c875746e69d6282e4233b32dfb1d07f418724'],
            }
        );
    });

    it('prints the supported delivery and recovery forms', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

        await expect(runDeliverCli(['--help'])).resolves.toBe(0);

        expect(log).toHaveBeenCalledExactlyOnceWith(
            [
                'Usage:',
                '  pnpm deliver <pr-number> --manual-test-report <json>',
                '  pnpm deliver <pr-number> (already-merged recovery)',
                '  pnpm deliver --recover-lock <pr-number> --owner <owner-oid>',
                '',
                MANUAL_TEST_REPORT_PROMPT,
            ].join('\n')
        );
    });

    it.each([
        [['42', '--unknown'], /unknown delivery option/],
        [['0'], /usage/i],
        [['--help', '--unknown'], /help takes no other arguments/],
    ])('rejects malformed arguments %#', (args, message) => {
        expect(() => parseCliArgs(args)).toThrow(message);
    });
});

describe('delivery author authentication', () => {
    const PR_NUMBER = 42;

    function mintEvent(permissions: MintPermissions): string {
        if (Object.hasOwn(permissions, 'actions')) {
            return 'mint:ledger-dispatch';
        }
        return Object.hasOwn(permissions, 'workflows') ? 'mint:author-workflow' : 'mint:author-ordinary';
    }

    function classificationDependencies(input: {
        root: string;
        baseSha: string;
        headSha: string;
        events: string[];
        authorMints: MintPermissions[];
        /** Fails the author mint that carries the workflow set, exercising a failure before tracker auth. */
        workflowMintFailure?: Error;
        /**
         * Replaces the recording author seam with a real backing (e.g. `authenticateRole` over a
         * stubbed request client), so the coordinator's permission request is observed through the
         * actual mint rather than a stub.
         */
        authenticateAuthorOverride?: (
            primaryRoot: string,
            permissions: MintPermissions
        ) => Promise<DeliveryAuthentication>;
        /** What the delivery domain throws instead of returning. */
        deliverError?: Error;
        /** The measurement-branch port the coordinator builds over one authentication. */
        ledgerRefPort?: (authentication: DeliveryAuthentication) => LedgerMeasurementRefPort;
    }): {
        dependencies: DeliveryCoordinatorDependencies;
        deliveredAuthentication: () => DeliveryAuthentication | undefined;
    } {
        const events = input.events;
        const ledgerRefPort = input.ledgerRefPort;
        const builtPorts: Array<{ authentication: DeliveryAuthentication; port: DeliveryPort }> = [];
        let delivered: DeliveryAuthentication | undefined;
        const authentication = (permissions: MintPermissions): DeliveryAuthentication => {
            input.authorMints.push(permissions);
            events.push(mintEvent(permissions));
            if (input.workflowMintFailure !== undefined && Object.hasOwn(permissions, 'workflows')) {
                throw input.workflowMintFailure;
            }
            return {
                minted: {
                    token: 'ghs_classification',
                    login: 'author[bot]',
                    actorNodeId: AUTHOR_BOT_NODE_ID,
                    permissions,
                },
                session: { configDir: '', env: {}, dispose: () => events.push('dispose') },
            };
        };
        const buildPort = (): DeliveryPort => ({
            liveDeliveryTarget: () => expect.fail('delivery domain should not run'),
            gateProvenance: () => {
                throw new Error('classification never reads Gate provenance');
            },
            mergeCommitMessage: () => {
                throw new Error('classification never reads a merge commit');
            },
            gateRequiredCheckNames: () => new Set(['Gate']),
            gateRequiredSkipAliases: () => new Map(),
            headCheckRuns: () => [],
            requiredStatusCheckContexts: () => ['Gate'],
            fetch: () => {
                events.push('fetch');
            },
            waitForMergeability: () => {
                throw new Error('classification never waits on mergeability');
            },
            lintLedgerCrossing: () => {
                throw new Error('classification never reads lint ledgers');
            },
            lintLedgerCrossingSince: () => {
                throw new Error('classification never reads lint ledgers');
            },
            ledgerMeasurementRuns: () => {
                throw new Error('classification never reads ledger measurements');
            },
            ledgerMeasurementPairRuns: () => {
                throw new Error('classification never reads ledger measurements');
            },
            liveLedgerMeasurementRuns: () => {
                throw new Error('classification never reads ledger measurements');
            },
            ledgerMeasurementJobs: () => {
                throw new Error('classification never reads ledger measurements');
            },
            pullRequest: (number) => {
                events.push('snapshot');
                expect(number).toBe(PR_NUMBER);
                return pullRequest({ baseRefOid: input.baseSha, headRefOid: input.headSha });
            },
            reviewState: () => {
                throw new Error('classification never reads review state');
            },
            reviewBundleDeliveryAuthorization: () => {
                throw new Error('classification never reads a review bundle');
            },
            dependents: () => {
                throw new Error('classification never reads dependents');
            },
            repositoryDeletesMergedBranches: () => {
                throw new Error('classification never reads merge policy');
            },
            merge: () => {
                throw new Error('classification never merges');
            },
            retarget: () => {
                throw new Error('classification never retargets');
            },
            deliveryReceipts: () => {
                throw new Error('classification never reads receipts');
            },
            deliveryReceiptProof: () => {
                throw new Error('classification never reads receipt proof');
            },
            addDeliveryReceipt: () => {
                throw new Error('classification never adds a receipt');
            },
            readDeliveryReceiptAuthority: () => {
                throw new Error('classification never reads receipt authority');
            },
            writeDeliveryReceiptAuthority: () => {
                throw new Error('classification never writes receipt authority');
            },
            clearDeliveryReceiptAuthority: () => {
                throw new Error('classification never clears receipt authority');
            },
            log: () => {
                throw new Error('classification never logs');
            },
        });
        const dependencies: DeliveryCoordinatorDependencies = {
            primaryRoot: () => input.root,
            serializeDelivery: (_primaryRoot, _number, operation) =>
                operation({
                    markRemoteMutationAttempt: () => events.push('mutate-attempt'),
                    markRemoteMutationKnownAbsent: () => events.push('mutate-known-absent'),
                    ownerOid: '',
                    registerSuccessfulCompletion: () => undefined,
                }),
            authenticateAuthor:
                input.authenticateAuthorOverride ?? (async (_primaryRoot, permissions) => authentication(permissions)),
            authenticateTracker: async () => {
                events.push('auth:tracker');
                return {
                    minted: {
                        token: 'ghs_tracker',
                        login: 'author[bot]',
                        actorNodeId: AUTHOR_BOT_NODE_ID,
                        permissions: { issues: 'write' },
                    },
                    session: { configDir: '', env: {}, dispose: () => events.push('dispose') },
                };
            },
            repositoryName: () => {
                events.push('repository');
                return 'jcosta33/sourdaw';
            },
            deliveryPort: (_repository, portAuthentication) => {
                events.push('port');
                const port = buildPort();
                builtPorts.push({ authentication: portAuthentication, port });
                return port;
            },
            trackerPort: () => ({
                withMutationLease: <Value>(operation: () => Value) => operation(),
                inspect: () => {
                    throw new Error('classification never inspects an issue');
                },
                update: () => {
                    throw new Error('classification never updates an issue');
                },
                comment: () => {
                    throw new Error('classification never comments on an issue');
                },
                log: () => {
                    throw new Error('classification never logs');
                },
            }),
            completeIssue: () => {
                throw new Error('classification never completes an issue');
            },
            deliver: (number, deliveredPort) => {
                events.push(`deliver:${number}`);
                delivered = builtPorts.find((entry) => entry.port.merge === deliveredPort.merge)?.authentication;
                if (input.deliverError !== undefined) {
                    throw input.deliverError;
                }
                return input.headSha;
            },
        };
        if (ledgerRefPort !== undefined) {
            dependencies.ledgerMeasurementRefPort = (_repository, refAuthentication) => {
                events.push('ledger-ref-port');
                return ledgerRefPort(refAuthentication);
            };
        }
        return { dependencies, deliveredAuthentication: () => delivered };
    }

    function commitRange(root: string, changedPath: string | undefined): { baseSha: string; headSha: string } {
        const run = (args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
        run(['init', '-b', 'main']);
        run(['config', 'user.name', 'Fixture']);
        run(['config', 'user.email', 'fixture@example.com']);
        writeFileSync(join(root, 'base.txt'), 'base\n');
        run(['add', 'base.txt']);
        run(['commit', '--no-gpg-sign', '-m', 'chore: base']);
        const baseSha = run(['rev-parse', 'HEAD']);
        if (changedPath !== undefined) {
            const target = join(root, changedPath);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, 'change\n');
            run(['add', '--', changedPath]);
            run(['commit', '--no-gpg-sign', '-m', 'feat: change']);
        }
        return { baseSha, headSha: run(['rev-parse', 'HEAD']) };
    }

    it('threads the CLI report through the coordinator to the author receipt before merging', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-manual-evidence-'));
        try {
            const { baseSha, headSha } = commitRange(root, 'scripts/deliverPullRequest.ts');
            const report = manualReportFixture(headSha);
            const snapshot = pullRequest({ baseRefOid: baseSha, headRefOid: headSha });
            const { port, calls, receipts } = fakePort({ primary: [snapshot, snapshot] });
            port.liveDeliveryTarget = () => ({ main: baseSha, head: headSha });
            port.lintLedgerCrossing = () => ({ main: baseSha, mergeBase: baseSha, paths: [] });
            const { dependencies } = classificationDependencies({
                root,
                baseSha,
                headSha,
                events: [],
                authorMints: [],
            });
            const classificationPort = dependencies.deliveryPort;
            let classified = false;
            dependencies.deliveryPort = (...args) => {
                if (classified) {
                    return port;
                }
                classified = true;
                return classificationPort(...args);
            };
            dependencies.deliver = deliverPullRequestWithTracker;

            await expect(
                runDeliverCli(['42', '--manual-test-report', JSON.stringify(report)], dependencies)
            ).resolves.toBe(0);

            expect(receipts).toHaveLength(1);
            expect(parseDeliveryReceipt(receipts[0]?.body ?? '')).toMatchObject({
                head: headSha,
                manualTestReport: report,
            });
            expect(calls).toContain(`merge:42:${headSha}`);
            expect(calls.indexOf('add-receipt:42')).toBeLessThan(calls.indexOf(`merge:42:${headSha}`));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    /**
     * Records every mint request and answers like GitHub would: the installation token carries
     * exactly the permissions the request body asked for, so a reverted or dropped permission
     * forwarding reaches the recorded bodies instead of being laundered by the stub's own echo.
     */
    function mintRecordingClient(): {
        requests: Array<{ url: string; body?: string }>;
        request: GitHubJsonClient;
    } {
        const requests: Array<{ url: string; body?: string }> = [];
        const request: GitHubJsonClient = async (url, init) => {
            requests.push({ url, body: init.body });
            if (url.endsWith('/access_tokens')) {
                return {
                    status: 201,
                    body: {
                        token: `ghs_deliver_${requests.length}`,
                        permissions: JSON.parse(init.body ?? '{}').permissions,
                    },
                };
            }
            if (url === 'https://api.github.com/app') {
                return { status: 200, body: { slug: 'hplovecraft208' } };
            }
            return {
                status: 200,
                body: { login: 'hplovecraft208[bot]', node_id: AUTHOR_BOT_NODE_ID, type: 'Bot' },
            };
        };
        return { requests, request };
    }

    function authorCredentialFile(primaryRoot: string): (path: string) => string {
        return (path) => {
            if (path === join(primaryRoot, '.env.sourdaw-author')) {
                return [
                    'SOURDAW_GITHUB_APP_ID=4650613',
                    'SOURDAW_GITHUB_APP_INSTALLATION_ID=154969409',
                    `SOURDAW_GITHUB_APP_PRIVATE_KEY="${mintPem.replaceAll('\n', '\\n')}"`,
                    '',
                ].join('\n');
            }
            throw new Error(`unexpected credential read in test: ${path}`);
        };
    }

    it('re-mints the author session with workflows write when the merge diff changes a workflow', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-classification-'));
        const events: string[] = [];
        const authorMints: MintPermissions[] = [];
        let deliveredAuthentication: DeliveryAuthentication | undefined;
        try {
            const { baseSha, headSha } = commitRange(root, '.github/workflows/health-gates.yml');
            const harness = classificationDependencies({ root, baseSha, headSha, events, authorMints });
            await coordinateDelivery(PR_NUMBER, harness.dependencies);
            deliveredAuthentication = harness.deliveredAuthentication();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
        expect(authorMints[0]).toEqual({ contents: 'write', pull_requests: 'write' });
        expect(authorMints[1]).toEqual({ contents: 'write', pull_requests: 'write', workflows: 'write' });
        expect(authorMints).toHaveLength(2);
        expect(authorMints[0]).not.toHaveProperty('workflows');
        expect(authorMints[1]).not.toHaveProperty('issues');
        expect(deliveredAuthentication?.minted.permissions).toEqual({
            contents: 'write',
            pull_requests: 'write',
            workflows: 'write',
        });
        expect(events).toEqual([
            'mint:author-ordinary',
            'repository',
            'port',
            'fetch',
            'snapshot',
            'mint:author-workflow',
            'dispose',
            'auth:tracker',
            'port',
            'deliver:42',
            'dispose',
            'dispose',
        ]);
    }, 30_000);

    it('keeps the ordinary author mint when the merge diff touches no workflow', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-classification-'));
        const events: string[] = [];
        const authorMints: MintPermissions[] = [];
        let deliveredAuthentication: DeliveryAuthentication | undefined;
        try {
            const { baseSha, headSha } = commitRange(root, 'scripts/deliverPullRequest.ts');
            const harness = classificationDependencies({ root, baseSha, headSha, events, authorMints });
            await coordinateDelivery(PR_NUMBER, harness.dependencies);
            deliveredAuthentication = harness.deliveredAuthentication();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
        expect(authorMints).toEqual([{ contents: 'write', pull_requests: 'write' }]);
        expect(authorMints[0]).not.toHaveProperty('workflows');
        expect(deliveredAuthentication?.minted.permissions).toEqual({ contents: 'write', pull_requests: 'write' });
        expect(events).toEqual([
            'mint:author-ordinary',
            'repository',
            'port',
            'fetch',
            'snapshot',
            'auth:tracker',
            'port',
            'deliver:42',
            'dispose',
            'dispose',
        ]);
    }, 30_000);

    function recordingLedgerRefPort(
        events: string[],
        authentication: DeliveryAuthentication
    ): LedgerMeasurementRefPort {
        const token = Object.keys(authentication.minted.permissions).sort().join('+');
        return {
            headRefs: (head) => {
                events.push(`head-refs:${token}`);
                return [{ ref: `refs/heads/ledger-measurement/${head}/${'d'.repeat(40)}`, sha: 'd'.repeat(40) }];
            },
            liveLedgerMeasurementRuns: () => [],
            mainContains: () => true,
            createRef: (ref) => events.push(`create-ref:${token}:${ref.split('/').at(-1) ?? ''}`),
            deleteRef: (ref) => events.push(`delete-ref:${token}:${ref.split('/').at(-1) ?? ''}`),
            dispatch: () => {
                events.push(`dispatch:${token}`);
                return { url: 'https://github.com/jcosta33/sourdaw/actions/runs/7001' };
            },
            log: () => undefined,
        };
    }

    it('never mints actions write for a delivery that needs no measurement, and sweeps with the ordinary token', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-classification-'));
        const events: string[] = [];
        const authorMints: MintPermissions[] = [];
        try {
            const range = commitRange(root, 'scripts/deliverPullRequest.ts');
            const harness = classificationDependencies({
                root,
                ...range,
                events,
                authorMints,
                ledgerRefPort: (authentication) => recordingLedgerRefPort(events, authentication),
            });
            await coordinateDelivery(PR_NUMBER, harness.dependencies);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
        expect(authorMints).toEqual([AUTHOR_MINT_PERMISSIONS]);
        expect(authorMints.some((permissions) => Object.hasOwn(permissions, 'actions'))).toBe(false);
        expect(events.slice(events.indexOf('deliver:42'))).toEqual([
            'deliver:42',
            'ledger-ref-port',
            'head-refs:contents+pull_requests',
            'mutate-attempt',
            `delete-ref:contents+pull_requests:${'d'.repeat(40)}`,
            'dispose',
            'dispose',
        ]);
    }, 30_000);

    it('dispatches a required measurement under a separate actions-write mint and refuses the delivery', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-classification-'));
        const events: string[] = [];
        const authorMints: MintPermissions[] = [];
        const head = 'b'.repeat(40);
        const main = 'c'.repeat(40);
        const required = new LedgerMeasurementDispatchRequired(
            PR_NUMBER,
            { main, mergeBase: 'merge-base', paths: ['src/a.ts'] },
            { head, main }
        );
        let refusal: unknown;
        try {
            const range = commitRange(root, 'scripts/deliverPullRequest.ts');
            const harness = classificationDependencies({
                root,
                ...range,
                events,
                authorMints,
                deliverError: required,
                ledgerRefPort: (authentication) => recordingLedgerRefPort(events, authentication),
            });
            refusal = await coordinateDelivery(PR_NUMBER, harness.dependencies).catch((error: unknown) => error);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
        expect(refusal).toBeInstanceOf(Error);
        expect(refusal).not.toBeInstanceOf(LedgerMeasurementDispatchRequired);
        expect(refusal).toHaveProperty(
            'message',
            `PR #42 crosses lint-ledger-bound paths src/a.ts; ledger measurement ` +
                `https://github.com/jcosta33/sourdaw/actions/runs/7001 for head ${head} on main ${main} is dispatched; ` +
                'rerun deliver after it completes'
        );
        expect(authorMints).toEqual([AUTHOR_MINT_PERMISSIONS, DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS]);
        expect(events.slice(events.indexOf('deliver:42'))).toEqual([
            'deliver:42',
            'mint:ledger-dispatch',
            'ledger-ref-port',
            'head-refs:actions+contents',
            'mutate-attempt',
            `delete-ref:actions+contents:${'d'.repeat(40)}`,
            'mutate-attempt',
            `create-ref:actions+contents:${main}`,
            'mutate-attempt',
            'dispatch:actions+contents',
            'dispose',
            'dispose',
            'dispose',
        ]);
    }, 30_000);

    const loseAnswer = (): never => {
        throw new Error('the answer was lost');
    };
    const measurementWrites: Array<[string, Partial<LedgerMeasurementRefPort>, boolean, RegExp]> = [
        ['every write is answered', {}, false, /is dispatched; rerun deliver/],
        ['the branch deletion answer is lost', { deleteRef: loseAnswer }, true, /the answer was lost/],
        ['the branch creation answer is lost', { createRef: loseAnswer }, true, /the answer was lost/],
        ['the dispatch answer is lost', { dispatch: loseAnswer }, true, /the answer was lost/],
    ];

    it.each(measurementWrites)(
        'holds the delivery lock only while a measurement write is in doubt: %s',
        async (_answer, lost, keepsLock, refusal) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-measurement-lock-'));
            const events: string[] = [];
            const head = 'b'.repeat(40);
            const main = 'c'.repeat(40);
            const required = new LedgerMeasurementDispatchRequired(
                PR_NUMBER,
                { main, mergeBase: 'merge-base', paths: ['src/a.ts'] },
                { head, main }
            );
            const range = commitRange(root, 'scripts/deliverPullRequest.ts');
            const restorePs = writeTrustedPsFixture(root);
            try {
                const { dependencies } = classificationDependencies({
                    root,
                    ...range,
                    events,
                    authorMints: [],
                    deliverError: required,
                    ledgerRefPort: (authentication) => ({
                        ...recordingLedgerRefPort(events, authentication),
                        ...lost,
                    }),
                });
                dependencies.serializeDelivery = withPullRequestDeliveryLock;

                await expect(coordinateDelivery(PR_NUMBER, dependencies)).rejects.toThrow(refusal);
                expect(deliveryLockExists(root, PR_NUMBER)).toBe(keepsLock);
            } finally {
                restorePs();
                removeTemporaryGitRepository(root);
            }
        },
        30_000
    );

    it('mints the deliver workflow set through the real author role when the coordinator classifies a workflow diff', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-classification-'));
        const events: string[] = [];
        const authorMints: MintPermissions[] = [];
        const { requests, request } = mintRecordingClient();
        let deliveredAuthentication: DeliveryAuthentication | undefined;
        try {
            const { baseSha, headSha } = commitRange(root, WORKFLOW_PATH);
            const harness = classificationDependencies({
                root,
                baseSha,
                headSha,
                events,
                authorMints,
                authenticateAuthorOverride: (primaryRoot, permissions) =>
                    authenticateRole({
                        primaryRoot,
                        role: 'author',
                        permissions,
                        readFile: authorCredentialFile(primaryRoot),
                        request,
                        env: {},
                    }),
            });
            await coordinateDelivery(PR_NUMBER, harness.dependencies);
            deliveredAuthentication = harness.deliveredAuthentication();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
        const mintBodies = requests.filter((entry) => entry.url.endsWith('/access_tokens'));
        expect(mintBodies).toHaveLength(2);
        expect(DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS).toEqual({
            contents: 'write',
            pull_requests: 'write',
            workflows: 'write',
        });
        expect(JSON.parse(mintBodies[0]?.body ?? '{}')).toEqual({ permissions: AUTHOR_MINT_PERMISSIONS });
        expect(JSON.parse(mintBodies[1]?.body ?? '{}')).toEqual({
            permissions: DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
        });
        expect(mintBodies[1]?.body).not.toContain('issues');
        expect(deliveredAuthentication?.minted.permissions).toEqual({
            contents: 'write',
            pull_requests: 'write',
            workflows: 'write',
        });
        expect(deliveredAuthentication?.minted.permissions).not.toHaveProperty('issues');
        expect(events).toEqual([
            'repository',
            'port',
            'fetch',
            'snapshot',
            'auth:tracker',
            'port',
            'deliver:42',
            'dispose',
        ]);
    }, 30_000);

    it('disposes the ordinary author session exactly once when the workflow re-mint fails before the tracker mint', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-classification-'));
        const events: string[] = [];
        const authorMints: MintPermissions[] = [];
        try {
            const { baseSha, headSha } = commitRange(root, WORKFLOW_PATH);
            const harness = classificationDependencies({
                root,
                baseSha,
                headSha,
                events,
                authorMints,
                workflowMintFailure: new Error('workflow mint is unavailable'),
            });
            await expect(coordinateDelivery(PR_NUMBER, harness.dependencies)).rejects.toThrow(
                'workflow mint is unavailable'
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
        expect(authorMints).toEqual([
            { contents: 'write', pull_requests: 'write' },
            { contents: 'write', pull_requests: 'write', workflows: 'write' },
        ]);
        expect(events).toEqual([
            'mint:author-ordinary',
            'repository',
            'port',
            'fetch',
            'snapshot',
            'mint:author-workflow',
            'dispose',
        ]);
    }, 30_000);
    it.each(['fresh', 'already merged', 'failed', 'cleanup failed', 'cleanup refused'] as const)(
        'cleans only after a fresh completed delivery and lock release: %s',
        async (scenario) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-cleanup-'));
            const events: string[] = [];
            try {
                const { baseSha, headSha } = commitRange(root, undefined);
                const { dependencies } = classificationDependencies({ root, baseSha, headSha, events: [], authorMints: [] });
                const snapshot = pullRequest({
                    state: scenario === 'already merged' ? 'MERGED' : 'OPEN',
                    body: relationshipBody('None.'),
                    mergedByActorNodeId: AUTHOR_BOT_NODE_ID,
                    baseRefOid: baseSha,
                    headRefOid: headSha,
                });
                const fake = fakePort({ primary: [snapshot, snapshot], dependentSets: [[]], receipts: [] });
                dependencies.deliveryPort = () => fake.port;
                dependencies.deliver = (number, port, tracker, mark, _report, fresh) =>
                    deliverPullRequestWithTracker(number, port, tracker, mark, manualReportFixture(headSha), fresh);
                let locked = false;
                dependencies.serializeDelivery = async (_root, _number, operation) => {
                    locked = true;
                    try {
                        return await operation({
                            markRemoteMutationAttempt: () => {},
                            ownerOid: '',
                            registerSuccessfulCompletion: () => {},
                        });
                    } finally {
                        locked = false;
                        events.push('released');
                    }
                };
                dependencies.prepareCleanup = (_root, current) => {
                    events.push('prepared');
                    return {
                        path: '/fixture', head: current.headRefOid, branch: current.headRefName,
                        detached: false, directory: { dev: 1, ino: 1, birthtimeMs: 1 },
                    };
                };
                const cleanups: { locked: boolean; previous: string | undefined; head: string }[] = [];
                dependencies.cleanupAfterDelivery = (_root, lane) => {
                    cleanups.push({ locked, previous: events.at(-1), head: lane.head });
                    events.push('cleaned');
                    if (scenario === 'cleanup failed') {
                        throw new Error('private diagnostic');
                    }
                    if (scenario === 'cleanup refused') {
                        throw new CleanupRefusal('worktree has changes');
                    }
                };
                dependencies.reportCleanupFailure = (message) => events.push(message);
                if (scenario === 'failed') {
                    dependencies.deliver = () => {
                        throw new Error('delivery refused');
                    };
                }
                const outcome = await coordinateDelivery(PR_NUMBER, dependencies).then(
                    () => 'fulfilled',
                    (error: unknown) => {
                        if (error instanceof Error) {
                            return error.message;
                        }
                        return 'unknown failure';
                    }
                );
                const expectedEvents: Record<typeof scenario, string[]> = {
                    fresh: ['prepared', 'released', 'cleaned'],
                    'already merged': ['released'],
                    failed: ['released'],
                    'cleanup failed': [
                        'prepared',
                        'released',
                        'cleaned',
                        'Delivery completed; local cleanup stopped for /fixture: Git or filesystem operation failed. Inspect the lane and branch before manual cleanup.',
                    ],
                    'cleanup refused': [
                        'prepared',
                        'released',
                        'cleaned',
                        'Delivery completed; local cleanup stopped for /fixture: worktree has changes. Inspect the lane and branch before manual cleanup.',
                    ],
                };
                const fresh = scenario !== 'already merged' && scenario !== 'failed';
                const expectedOutcomes: Record<typeof scenario, string> = {
                    fresh: 'fulfilled',
                    'already merged': 'fulfilled',
                    failed: 'delivery refused',
                    'cleanup failed': 'fulfilled',
                    'cleanup refused': 'fulfilled',
                };
                expect(outcome).toBe(expectedOutcomes[scenario]);
                expect(events).toEqual(expectedEvents[scenario]);
                expect(cleanups).toEqual(fresh ? [{ locked: false, previous: 'released', head: headSha }] : []);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );

    async function coordinateWithGraphRefresh(options: {
        deliveryFails: boolean;
        refresh: (primary: string) => void;
    }): Promise<{ root: string; events: string[]; outcome: PromiseSettledResult<void> }> {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-graph-'));
        const events: string[] = [];
        try {
            const { baseSha, headSha } = commitRange(root, undefined);
            const { dependencies } = classificationDependencies({
                root,
                baseSha,
                headSha,
                events,
                authorMints: [],
            });
            dependencies.deliver = () => {
                if (options.deliveryFails) {
                    throw new Error('delivery refused');
                }
                return headSha;
            };
            dependencies.refreshCommitGraph = (primary) => {
                events.push(`refresh:${primary}`);
                options.refresh(primary);
            };
            dependencies.reportCleanupFailure = (message) => events.push(message);
            const [outcome] = await Promise.allSettled([coordinateDelivery(PR_NUMBER, dependencies)]);
            return { root, events, outcome };
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }

    it('refreshes the commit-graph once with the primary root', async () => {
        const { root, events, outcome } = await coordinateWithGraphRefresh({
            deliveryFails: false,
            refresh: () => {},
        });
        expect(outcome.status).toBe('fulfilled');
        expect(events.filter((event) => event === 'cleanup' || event.startsWith('refresh:'))).toEqual([
            `refresh:${root}`,
        ]);
    }, 30_000);

    it('keeps a completed merge successful when the commit-graph refresh fails and reports the first error line', async () => {
        const { events, outcome } = await coordinateWithGraphRefresh({
            deliveryFails: false,
            refresh: () => {
                throw new Error('fatal: unable to create commit-graph-chain.lock\nsecond line');
            },
        });
        expect(outcome.status).toBe('fulfilled');
        expect(events.at(-1)).toBe(
            'Delivery completed; the commit-graph refresh failed: fatal: unable to create commit-graph-chain.lock'
        );
    }, 30_000);

    it('does not refresh the commit-graph when delivery did not merge', async () => {
        const { events, outcome } = await coordinateWithGraphRefresh({
            deliveryFails: true,
            refresh: () => {},
        });
        expect(outcome.status).toBe('rejected');
        expect(events.some((event) => event.startsWith('refresh:'))).toBe(false);
    }, 30_000);

    it('reports a commit-graph refresh that exceeds its bound as a refresh failure and still resolves', async () => {
        const fakeBin = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-slow-git-'));
        try {
            const fakeGit = join(fakeBin, 'git');
            const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
            writeFileSync(
                fakeGit,
                `#!/bin/sh\nif [ "$1" = commit-graph ]; then exec sleep 30; fi\nexec "${realGit}" "$@"\n`,
                { mode: 0o755 }
            );
            vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH ?? ''}`);
            const { events, outcome } = await coordinateWithGraphRefresh({
                deliveryFails: false,
                refresh: (primary) => refreshCommitGraph(primary, 200),
            });
            expect(outcome.status).toBe('fulfilled');
            expect(events.at(-1)).toMatch(/^Delivery completed; the commit-graph refresh failed: .*ETIMEDOUT/);
        } finally {
            vi.unstubAllEnvs();
            rmSync(fakeBin, { recursive: true, force: true });
        }
    }, 30_000);

    it('the default commit-graph refresh adds a split layer, keeps the graph valid and never deletes objects or packs', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-deliver-graph-real-'));
        const git = (args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
        const commitFile = (name: string): void => {
            writeFileSync(join(root, name), `${name}\n`);
            git(['add', name]);
            git(['commit', '--no-gpg-sign', '-m', `feat: ${name}`]);
        };
        const objectsDir = join(root, '.git', 'objects');
        const listStoreFiles = (): string[] => {
            const entries = readdirSync(objectsDir, { recursive: true, encoding: 'utf8' });
            const outsideGraphs = entries.filter((entry) => !entry.startsWith(join('info', 'commit-graphs')));
            return outsideGraphs.filter((entry) => statSync(join(objectsDir, entry)).isFile()).sort();
        };
        try {
            commitRange(root, 'one.txt');
            // A commit otherwise starts detached auto-maintenance, whose lock races the store listing.
            git(['config', 'maintenance.auto', 'false']);
            for (const name of ['two.txt', 'three.txt', 'four.txt', 'five.txt']) {
                commitFile(name);
            }
            const chain = join(objectsDir, 'info', 'commit-graphs', 'commit-graph-chain');
            const chainLayers = (): string[] => readFileSync(chain, 'utf8').trim().split('\n');
            expect(existsSync(chain)).toBe(false);
            refreshCommitGraph(root);
            const [baseLayer] = chainLayers();

            commitFile('six.txt');
            const storeBefore = listStoreFiles();
            refreshCommitGraph(root);

            expect(listStoreFiles()).toEqual(storeBefore);
            // One new commit is below git's size ratio, so the split write adds a layer and keeps the base.
            const layers = chainLayers();
            expect(layers).toHaveLength(2);
            expect(layers[0]).toBe(baseLayer);
            expect(() => git(['commit-graph', 'verify'])).not.toThrow();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);
});

describe('delivery shell boundary', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('judges lint-ledger crossings against the supplied main and head objects', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args) => {
                captures.push({ command, args });
                const read = lintLedgerGitRead(command, args);
                if (read === undefined) {
                    throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
                }
                return read;
            },
            run: () => {
                throw new Error('lint-ledger crossing reads never run a command');
            },
        });

        expect(port.lintLedgerCrossing({ head: 'head-oid', main: 'main-oid' })).toEqual({
            main: 'main-oid',
            mergeBase: 'merge-base',
            paths: [],
        });
        expect(captures.every(({ command }) => command === 'git')).toBe(true);
        expect(captures.slice(0, 3).map(({ args }) => args)).toEqual([
            ['rev-parse', '--verify', '--end-of-options', 'main-oid^{commit}'],
            ['rev-parse', '--verify', '--end-of-options', 'head-oid^{commit}'],
            ['merge-base', 'main-oid', 'head-oid'],
        ]);
    });

    it('reads lint-ledger git output untrimmed so a leading-space path survives NUL splitting', () => {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args, options) => {
                const read = lintLedgerGitRead(command, args);
                if (read === undefined) {
                    throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
                }
                if (args[0] === 'ls-tree') {
                    return '100644 blob 0123abc\teslint-suppressions.json\0';
                }
                if (args[0] === 'cat-file') {
                    return JSON.stringify({ ' x.ts': {} });
                }
                if (args[0] === 'diff') {
                    return options?.trim === false ? ' x.ts\0' : 'x.ts';
                }
                return read;
            },
            run: () => undefined,
        });

        expect(port.lintLedgerCrossing({ head: 'head-oid', main: 'main-oid' }).paths).toEqual([' x.ts']);
    });

    describe('ledger measurement branch shell port', () => {
        const head = 'b'.repeat(40);
        const main = 'c'.repeat(40);
        const pairRef = `refs/heads/ledger-measurement/${head}/${main}`;

        function recordingPort(answer: (args: string[]) => string = () => '') {
            const captures: string[][] = [];
            const port = ledgerMeasurementRefShellPort(
                'jcosta33/sourdaw',
                {
                    capture: (command, args) => {
                        captures.push([command, ...args]);
                        return answer(args);
                    },
                },
                () => undefined
            );
            return { port, captures };
        }

        it('dispatches on the pair branch with the head as its only input', () => {
            const { port, captures } = recordingPort(() =>
                JSON.stringify({
                    workflow_run_id: 7001,
                    html_url: 'https://github.com/jcosta33/sourdaw/actions/runs/7001',
                })
            );

            expect(port.dispatch(`ledger-measurement/${head}/${main}`, head)).toEqual({
                url: 'https://github.com/jcosta33/sourdaw/actions/runs/7001',
            });
            expect(captures).toEqual([
                [
                    'gh',
                    'api',
                    '--method',
                    'POST',
                    'repos/jcosta33/sourdaw/actions/workflows/ledger-measurement.yml/dispatches',
                    '-f',
                    `ref=ledger-measurement/${head}/${main}`,
                    '-f',
                    `inputs[head]=${head}`,
                    '-F',
                    'return_run_details=true',
                ],
            ]);
        });

        it.each([
            ['main', 'main'],
            ['the pair branch of another head', `ledger-measurement/${main}/${main}`],
            ['a branch outside the family', `ledger/${head}/${main}`],
        ])('refuses to dispatch on %s before any API call', (_label, branch) => {
            const { port, captures } = recordingPort();

            expect(() => port.dispatch(branch, head)).toThrow(`is not the pair branch of head ${head}`);
            expect(captures).toEqual([]);
        });

        it('reports no run URL when the dispatch response carries none', () => {
            const { port } = recordingPort();

            expect(port.dispatch(`ledger-measurement/${head}/${main}`, head)).toEqual({ url: undefined });
        });

        it('creates a measurement branch with a POST that carries no force field and never PATCHes', () => {
            const { port, captures } = recordingPort();

            port.createRef(pairRef, main);

            expect(captures).toEqual([
                [
                    'gh',
                    'api',
                    '--method',
                    'POST',
                    'repos/jcosta33/sourdaw/git/refs',
                    '-f',
                    `ref=${pairRef}`,
                    '-f',
                    `sha=${main}`,
                ],
            ]);
            expect(captures.flat().some((arg) => /force/iu.test(arg))).toBe(false);
            expect(captures.flat()).not.toContain('PATCH');
        });

        it.each([
            ['main', 'refs/heads/main', main],
            ['a short head', `refs/heads/ledger-measurement/${head.slice(1)}/${main}`, main],
            ['a tag', `refs/tags/ledger-measurement/${head}/${main}`, main],
            ['a nested name', `refs/heads/ledger-measurement/${head}/${main}/x`, main],
            ['a commit other than the main it names', pairRef, head],
        ])('refuses to create %s before any API call', (_label, ref, sha) => {
            const { port, captures } = recordingPort();

            expect(() => port.createRef(ref, sha)).toThrow();
            expect(captures).toEqual([]);
        });

        it('deletes a measurement branch by its full ref path', () => {
            const { port, captures } = recordingPort();

            port.deleteRef(pairRef);

            expect(captures).toEqual([['gh', 'api', '--method', 'DELETE', `repos/jcosta33/sourdaw/git/${pairRef}`]]);
        });

        it.each([
            ['main', 'refs/heads/main'],
            ['another branch', 'refs/heads/agent/7690/fix'],
            ['a family prefix without a main', `refs/heads/ledger-measurement/${head}`],
        ])('refuses to delete %s before any API call', (_label, ref) => {
            const { port, captures } = recordingPort();

            expect(() => port.deleteRef(ref)).toThrow(
                `${ref} is not refs/heads/ledger-measurement/<head>/<main> of full commit ids`
            );
            expect(captures).toEqual([]);
        });

        it('lists a head’s measurement branches through matching-refs, every page', () => {
            const { port, captures } = recordingPort(() =>
                JSON.stringify([[{ ref: pairRef, object: { sha: main, type: 'commit' } }], []])
            );

            expect(port.headRefs(head)).toEqual([{ ref: pairRef, sha: main }]);
            expect(captures).toEqual([
                [
                    'gh',
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/jcosta33/sourdaw/git/matching-refs/heads/ledger-measurement/${head}/`,
                ],
            ]);
        });

        it('checks the measured main against the fetched origin/main', () => {
            const { port, captures } = recordingPort();

            expect(port.mainContains(main)).toBe(true);
            expect(captures).toEqual([
                ['git', 'merge-base', '--is-ancestor', '--end-of-options', main, 'refs/remotes/origin/main'],
            ]);
            expect(
                recordingPort(() => {
                    throw new Error('exit 1');
                }).port.mainContains(main)
            ).toBe(false);
        });
    });

    it('lists measurement runs of the workflow file by dispatch event on every branch and reads every identifying field', () => {
        const paths: string[] = [];
        const run = {
            id: 7001,
            run_number: 11,
            run_attempt: 1,
            path: '.github/workflows/ledger-measurement.yml',
            event: 'workflow_dispatch',
            head_branch: 'main',
            head_sha: 'a'.repeat(40),
            display_title: `Ledger measurement ${'b'.repeat(40)}`,
            status: 'completed',
            conclusion: 'success',
            html_url: 'https://github.com/jcosta33/sourdaw/actions/runs/7001',
            check_suite_id: 9001,
        };
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                paths.push(args.at(-1) ?? '');
                return JSON.stringify([{ total_count: 1, workflow_runs: [run] }]);
            },
            run: () => undefined,
        });

        expect(port.ledgerMeasurementRuns()).toEqual([
            {
                id: 7001,
                runNumber: 11,
                runAttempt: 1,
                path: run.path,
                event: 'workflow_dispatch',
                headBranch: 'main',
                headSha: run.head_sha,
                displayTitle: run.display_title,
                status: 'completed',
                conclusion: 'success',
                htmlUrl: run.html_url,
                checkSuiteId: 9001,
            },
        ]);
        expect(paths[0]).toMatch(
            /^repos\/jcosta33\/sourdaw\/actions\/workflows\/ledger-measurement\.yml\/runs\?event=workflow_dispatch&created=%3E%3D\d{4}-\d{2}-\d{2}&per_page=100$/u
        );
    });

    describe('window-free measurement run listings', () => {
        const head = 'b'.repeat(40);
        const main = 'c'.repeat(40);
        const branch = `ledger-measurement/${head}/${main}`;
        const runsPath = 'repos/jcosta33/sourdaw/actions/workflows/ledger-measurement.yml/runs';

        function apiRun(id: number, status: string) {
            return {
                id,
                run_number: id,
                run_attempt: 1,
                path: '.github/workflows/ledger-measurement.yml',
                event: 'workflow_dispatch',
                head_branch: branch,
                head_sha: main,
                display_title: `Ledger measurement ${head}`,
                status,
                conclusion: status === 'completed' ? 'failure' : null,
                html_url: `https://github.com/jcosta33/sourdaw/actions/runs/${id}`,
                check_suite_id: 9001,
            };
        }

        function listingPort(answer: (path: string) => unknown) {
            const paths: string[] = [];
            const port = shellPort('jcosta33/sourdaw', {
                capture: (_command, args) => {
                    const path = args.at(-1) ?? '';
                    paths.push(path);
                    return JSON.stringify(answer(path));
                },
                run: () => undefined,
            });
            return { port, paths };
        }

        it('lists one pair by its branch alone, with no creation bound', () => {
            const { port, paths } = listingPort(() => [{ total_count: 1, workflow_runs: [apiRun(6001, 'completed')] }]);

            expect(port.ledgerMeasurementPairRuns({ head, main }).map((run) => run.id)).toEqual([6001]);
            expect(paths).toEqual([
                `${runsPath}?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=100`,
            ]);
        });

        it('refuses a pair listing that stops short of its total', () => {
            const { port } = listingPort(() => [{ total_count: 2, workflow_runs: [apiRun(6001, 'completed')] }]);

            expect(() => port.ledgerMeasurementPairRuns({ head, main })).toThrow(
                `ledger measurement runs on ${branch} is incomplete: 1 of 2 item(s) read`
            );
        });

        it('lists live runs by every live status in lifecycle order, with no creation bound, once per run', () => {
            const { port, paths } = listingPort((path) => {
                const status = /status=([a-z_]+)/u.exec(path)?.[1] ?? '';
                const runs = status === 'queued' || status === 'in_progress' ? [apiRun(7001, status)] : [];
                return [{ total_count: runs.length, workflow_runs: runs }];
            });

            const live = port.liveLedgerMeasurementRuns();

            expect(paths).toEqual(
                ['requested', 'pending', 'waiting', 'queued', 'in_progress'].map(
                    (status) => `${runsPath}?event=workflow_dispatch&status=${status}&per_page=100`
                )
            );
            expect(live.map((run) => [run.id, run.status])).toEqual([[7001, 'in_progress']]);
        });

        it('refuses a live listing that stops short of its total', () => {
            const { port } = listingPort(() => [{ total_count: 1001, workflow_runs: [] }]);

            expect(() => port.liveLedgerMeasurementRuns()).toThrow(
                'requested ledger measurement runs is incomplete: 0 of 1001 item(s) read'
            );
        });
    });

    it('reads the latest attempt jobs and the check suite app of a measurement run', () => {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const path = args.at(-1) ?? '';
                if (path === 'repos/jcosta33/sourdaw/check-suites/9001') {
                    return JSON.stringify({ id: 9001, app: { node_id: 'MDM6QXBwMTUzNjg=' } });
                }
                expect(path).toBe('repos/jcosta33/sourdaw/actions/runs/7001/attempts/2/jobs?per_page=100');
                return JSON.stringify([
                    { total_count: 1, jobs: [{ name: 'Measure the lint ledgers', conclusion: 'success' }] },
                ]);
            },
            run: () => undefined,
        });

        expect(port.ledgerMeasurementJobs({ id: 7001, runAttempt: 2, checkSuiteId: 9001 })).toEqual({
            appNodeId: 'MDM6QXBwMTUzNjg=',
            jobs: [{ name: 'Measure the lint ledgers', conclusion: 'success' }],
        });
    });

    function rollupPort(pages: Array<RollupPageFixture | string>) {
        const captures: Array<{ command: string; args: string[] }> = [];
        const remaining = [...pages];
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args) => {
                captures.push({ command, args });
                const joined = args.join(' ');
                if (joined.includes('pr view')) {
                    return JSON.stringify(shellPullRequest(pullRequest()));
                }
                const page = remaining.shift();
                if (page === undefined) {
                    throw new Error(`unexpected capture: ${command} ${joined}`);
                }
                return typeof page === 'string' ? page : rollupResponse(page);
            },
            run: () => undefined,
        });
        return { captures, port };
    }

    function rollupCaptures(captures: Array<{ command: string; args: string[] }>): string[] {
        return captures.map((entry) => entry.args.join(' ')).filter((joined) => joined.includes('statusCheckRollup'));
    }

    /**
     * The rollup decides whether an UNSTABLE head merges, so both arms of the union have to reach
     * the snapshot. A dropped StatusContext would take a failing external check with it.
     */
    it('asks GitHub for the head rollup and normalizes both arms of its union', () => {
        const { captures, port } = rollupPort([
            {
                nodes: [
                    {
                        __typename: 'CheckRun',
                        id: 'CR_1',
                        name: 'Gate',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                        startedAt: REVIEW_RUN_START,
                    },
                    {
                        __typename: 'CheckRun',
                        id: 'CR_2',
                        name: 'Lint',
                        status: 'COMPLETED',
                        conclusion: 'CANCELLED',
                        startedAt: PUSH_RUN_START,
                    },
                    {
                        __typename: 'CheckRun',
                        id: 'CR_3',
                        name: 'End-to-end 1/12',
                        status: 'IN_PROGRESS',
                        conclusion: '',
                        startedAt: '',
                    },
                    {
                        __typename: 'StatusContext',
                        id: 'SC_1',
                        databaseId: 1,
                        context: 'coverage/external',
                        state: 'FAILURE',
                        createdAt: PUSH_RUN_START,
                    },
                    {
                        __typename: 'StatusContext',
                        id: 'SC_2',
                        databaseId: 1,
                        context: 'deploy/preview',
                        state: 'PENDING',
                        createdAt: null,
                    },
                ],
            },
        ]);

        const checkRuns = port.headCheckRuns(42, 'head');

        expect(rollupCaptures(captures)).toHaveLength(1);
        expect(rollupCaptures(captures)[0]).toContain('oid=head');
        expect(checkRuns).toEqual([
            { name: 'Gate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: REVIEW_RUN_START },
            { name: 'Lint', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: PUSH_RUN_START },
            { name: 'End-to-end 1/12', status: 'IN_PROGRESS', conclusion: null, startedAt: null },
            { name: 'coverage/external', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: PUSH_RUN_START },
            { name: 'deploy/preview', status: 'PENDING', conclusion: null, startedAt: null },
        ]);
    });

    /**
     * The rollup read is the only place recency evidence can enter, so the query has to ask for it.
     * Without these fields every attempt arrives unordered and the newest-attempt rule degrades,
     * silently, to counting every attempt a head ever carried.
     */
    it('asks the rollup for the evidence that orders one name attempts', () => {
        const { captures, port } = rollupPort([{ nodes: rollupNodes([checkRun()]) }]);

        port.headCheckRuns(42, 'head');

        const query = rollupCaptures(captures)[0] ?? '';
        expect(query).toContain('on CheckRun{id name status conclusion startedAt}');
        expect(query).toContain('on StatusContext{id context state createdAt}');
    });

    /**
     * A rollup read can refuse, and `pullRequest` is called for every dependent and for an
     * already-merged head — both after the squash has landed. Keeping the read off the snapshot is
     * what stops a transient GitHub failure from stranding dependents on a merged branch.
     */
    it('reads no rollup when asked for a pull-request snapshot', () => {
        const { captures, port } = rollupPort([{ nodes: rollupNodes([checkRun()]) }]);

        const snapshot = port.pullRequest(42);

        expect(snapshot.headRefOid).toBe('head');
        expect(rollupCaptures(captures)).toEqual([]);
        expect(captures.find((capture) => capture.args.includes('view'))?.args.join(' ')).toContain('mergeable');

        port.headCheckRuns(42, 'head');

        expect(rollupCaptures(captures)).toHaveLength(1);
    });

    it.each([
        { __typename: 'Bot' as const, id: AUTHOR_BOT_NODE_ID },
        { __typename: 'User' as const, id: ORCHESTRATOR_USER_NODE_ID },
    ])('normalizes the typed historical merger $id', (actor) => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args) => {
                captures.push({ command, args });
                const joined = args.join(' ');
                if (joined.includes('pr view')) {
                    return JSON.stringify(
                        shellPullRequest(pullRequest({ state: 'MERGED', mergedByActorNodeId: AUTHOR_BOT_NODE_ID }))
                    );
                }
                if (joined.includes('mergedBy{__typename')) {
                    return args.join('\u0000') ===
                        [
                            'api',
                            'graphql',
                            '-f',
                            'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergedBy{__typename ... on Bot{id} ... on User{id}}}}}',
                            '-f',
                            'owner=jcosta33',
                            '-f',
                            'name=sourdaw',
                            '-F',
                            'number=42',
                        ].join('\u0000')
                        ? shellMergedByGraphql(actor)
                        : shellMergedByGraphql({ __typename: 'Bot', id: REVIEWER_BOT_NODE_ID });
                }
                throw new Error(`unexpected capture: ${command} ${joined}`);
            },
            run: () => undefined,
        });

        expect(port.pullRequest(42).mergedByActorNodeId).toBe(actor.id);
        expect(captures[0]?.args.join(' ')).toContain('mergedBy');
        expect(captures[1]?.args).toEqual([
            'api',
            'graphql',
            '-f',
            'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergedBy{__typename ... on Bot{id} ... on User{id}}}}}',
            '-f',
            'owner=jcosta33',
            '-f',
            'name=sourdaw',
            '-F',
            'number=42',
        ]);
    });

    it('preserves paginated REST issue-comment response order for receipt authority', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const comment = (id: string, receiptBody: string, createdAt: string) => ({
            node_id: id,
            body: receiptBody,
            user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
            created_at: createdAt,
            updated_at: createdAt,
        });
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args) => {
                captures.push({ command, args });
                return JSON.stringify([
                    [
                        comment(
                            'IC_x',
                            deliveryReceiptBody(42, 'head', relationshipBody('Closes #2372'), 2372),
                            '2026-08-21T00:00:01Z'
                        ),
                    ],
                    [
                        comment(
                            'IC_y',
                            deliveryReceiptBody(42, 'head', relationshipBody('Closes #2373'), 2373),
                            '2026-08-21T00:00:00Z'
                        ),
                    ],
                ]);
            },
            run: () => undefined,
        });

        expect(port.deliveryReceipts(42).map(({ id }) => id)).toEqual(['IC_x', 'IC_y']);
        expect(captures[0]?.args).toEqual([
            'api',
            '--paginate',
            '--slurp',
            'repos/jcosta33/sourdaw/issues/42/comments?per_page=100',
        ]);
    });

    it('reads complete shellPort receipt comments in ascending issue-comment order and proves the full immutable sequence with GraphQL', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const comment = (
            id: string,
            receiptBody: string,
            author: { nodeId: string | null; login: string; type: string }
        ) => ({
            node_id: id,
            body: receiptBody,
            user: { node_id: author.nodeId, login: author.login, type: author.type },
            created_at: '2026-08-21T00:00:00Z',
            updated_at: '2026-08-21T00:00:00Z',
        });
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                captures.push({ command: 'gh', args });
                const joined = args.join(' ');
                if (joined.includes('issues/42/comments?per_page=100')) {
                    return JSON.stringify([
                        [
                            comment('IC_author_note', 'ordinary note', {
                                nodeId: AUTHOR_BOT_NODE_ID,
                                login: 'renamed-author[bot]',
                                type: 'Bot',
                            }),
                            comment(
                                'IC_foreign_copy',
                                deliveryReceiptBody(42, 'head', relationshipBody('Closes #2372'), 2372),
                                {
                                    nodeId: null,
                                    login: 'jcosta33',
                                    type: 'User',
                                }
                            ),
                        ],
                        [
                            comment(
                                'IC_receipt_older',
                                visibleDeliveryReceiptBody(
                                    42,
                                    'head',
                                    relationshipBody('Closes #2372'),
                                    2372,
                                    'successful'
                                ),
                                {
                                    nodeId: AUTHOR_BOT_NODE_ID,
                                    login: 'renamed-author[bot]',
                                    type: 'Bot',
                                }
                            ),
                            comment(
                                'IC_receipt_newest',
                                visibleDeliveryReceiptBody(
                                    42,
                                    'head',
                                    relationshipBody('Closes #2373'),
                                    2373,
                                    'successful'
                                ),
                                {
                                    nodeId: AUTHOR_BOT_NODE_ID,
                                    login: 'renamed-author[bot]',
                                    type: 'Bot',
                                }
                            ),
                        ],
                    ]);
                }
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    return shellDeliveryReceiptProofResponse([
                        'IC_author_note',
                        'IC_foreign_copy',
                        'IC_receipt_older',
                        'IC_receipt_newest',
                    ]);
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(port.deliveryReceipts(42).map(({ id }) => id)).toEqual([
            'IC_author_note',
            'IC_foreign_copy',
            'IC_receipt_older',
            'IC_receipt_newest',
        ]);
        expect(port.deliveryReceiptProof(42)).toEqual(
            deliveryReceiptProofForIds(['IC_author_note', 'IC_foreign_copy', 'IC_receipt_older', 'IC_receipt_newest'])
        );
        expect(captures).toEqual([
            {
                command: 'gh',
                args: ['api', '--paginate', '--slurp', 'repos/jcosta33/sourdaw/issues/42/comments?per_page=100'],
            },
            {
                command: 'gh',
                args: [
                    'api',
                    'graphql',
                    '-f',
                    ORDERED_RECEIPT_PROOF_QUERY,
                    '-f',
                    'owner=jcosta33',
                    '-f',
                    'name=sourdaw',
                    '-F',
                    'number=42',
                ],
            },
        ]);
    });

    it('reads a stable multi-page GraphQL receipt proof to the final page before trusting the sequence', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                captures.push({ command: 'gh', args });
                const joined = args.join(' ');
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    if (joined.includes('cursor=cursor-1')) {
                        return shellDeliveryReceiptProofResponse(['IC_receipt_older', 'IC_receipt_newest'], {
                            totalCount: 4,
                        });
                    }
                    return shellDeliveryReceiptProofResponse(['IC_author_note', 'IC_foreign_copy'], {
                        totalCount: 4,
                        hasNextPage: true,
                        endCursor: 'cursor-1',
                    });
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(port.deliveryReceiptProof(42)).toEqual(
            deliveryReceiptProofForIds(['IC_author_note', 'IC_foreign_copy', 'IC_receipt_older', 'IC_receipt_newest'])
        );
        expect(captures).toEqual([
            {
                command: 'gh',
                args: [
                    'api',
                    'graphql',
                    '-f',
                    ORDERED_RECEIPT_PROOF_QUERY,
                    '-f',
                    'owner=jcosta33',
                    '-f',
                    'name=sourdaw',
                    '-F',
                    'number=42',
                ],
            },
            {
                command: 'gh',
                args: [
                    'api',
                    'graphql',
                    '-f',
                    ORDERED_RECEIPT_PROOF_QUERY,
                    '-f',
                    'owner=jcosta33',
                    '-f',
                    'name=sourdaw',
                    '-F',
                    'number=42',
                    '-f',
                    'cursor=cursor-1',
                ],
            },
        ]);
    });

    it('requests GraphQL receipt proof in updated-at ascending order', () => {
        const captures: string[] = [];
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const joined = args.join(' ');
                captures.push(joined);
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    return shellDeliveryReceiptProofResponse([]);
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(port.deliveryReceiptProof(42)).toEqual(deliveryReceiptProofForIds([]));
        expect(captures).toEqual([
            `api graphql -f ${ORDERED_RECEIPT_PROOF_QUERY} -f owner=jcosta33 -f name=sourdaw -F number=42`,
        ]);
    });

    it('keeps the receipt proof query on the live-supported UPDATED_AT enum path', () => {
        expect(ORDERED_RECEIPT_PROOF_QUERY).toContain('field:UPDATED_AT');
        expect(ORDERED_RECEIPT_PROOF_QUERY).not.toContain('field:CREATED_AT');
    });

    it('accepts a reordered GraphQL receipt proof when the REST comment lineage is complete and unedited', () => {
        const closes = relationshipBody('Closes #2372');
        const visibleReceipt = visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful');
        const { port, calls, tracker } = fakePort({
            primary: [pullRequest({ state: 'MERGED', body: closes, mergedByActorNodeId: AUTHOR_BOT_NODE_ID })],
            dependentSets: [[]],
            receipts: [
                {
                    id: 'IC_author_note',
                    body: 'ordinary author note',
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:00Z',
                    updatedAt: '2026-08-21T00:00:00Z',
                },
                {
                    id: 'IC_visible_receipt',
                    body: visibleReceipt,
                    authorNodeId: AUTHOR_BOT_NODE_ID,
                    authorLogin: 'renamed-author[bot]',
                    authorType: 'Bot',
                    createdAt: '2026-08-21T00:00:01Z',
                    updatedAt: '2026-08-21T00:00:01Z',
                },
            ],
            persistedReceiptAuthority: {
                phase: 'merge-authorized',
                receiptId: 'IC_visible_receipt',
                receiptBody: visibleReceipt,
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            },
            deliveryReceiptProof: {
                totalCount: 2,
                latestCommentId: 'IC_visible_receipt',
                commentIds: ['IC_visible_receipt', 'IC_author_note'],
                editedCommentIds: [],
            },
        });

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('complete:2372');
        expect(calls).toContain('receipt-authority:read:merge-authorized:IC_visible_receipt');
        expect(calls).toContain('receipt-authority:write:terminal:IC_visible_receipt');
    });

    it('fails shellPort receipt proof when GraphQL cursors cycle across later pages even if the final count could still be reached', () => {
        let cursorOneReads = 0;
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const joined = args.join(' ');
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    if (joined.includes('cursor=cursor-2')) {
                        return shellDeliveryReceiptProofResponse(['IC_c'], {
                            totalCount: 4,
                            hasNextPage: true,
                            endCursor: 'cursor-1',
                        });
                    }
                    if (joined.includes('cursor=cursor-1')) {
                        cursorOneReads += 1;
                        return cursorOneReads === 1
                            ? shellDeliveryReceiptProofResponse(['IC_b'], {
                                  totalCount: 4,
                                  hasNextPage: true,
                                  endCursor: 'cursor-2',
                              })
                            : shellDeliveryReceiptProofResponse(['IC_d'], {
                                  totalCount: 4,
                              });
                    }
                    return shellDeliveryReceiptProofResponse(['IC_a'], {
                        totalCount: 4,
                        hasNextPage: true,
                        endCursor: 'cursor-1',
                    });
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(() => port.deliveryReceiptProof(42)).toThrow(/cannot inspect delivery receipts for PR #42/i);
    });

    it('fails shellPort receipt proof when a continuing GraphQL page adds no unseen comment ids even if a later page would finish the count', () => {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const joined = args.join(' ');
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    if (joined.includes('cursor=cursor-2')) {
                        return shellDeliveryReceiptProofResponse(['IC_b', 'IC_c'], {
                            totalCount: 3,
                        });
                    }
                    if (joined.includes('cursor=cursor-1')) {
                        return shellDeliveryReceiptProofResponse([], {
                            totalCount: 3,
                            hasNextPage: true,
                            endCursor: 'cursor-2',
                        });
                    }
                    return shellDeliveryReceiptProofResponse(['IC_a'], {
                        totalCount: 3,
                        hasNextPage: true,
                        endCursor: 'cursor-1',
                    });
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(() => port.deliveryReceiptProof(42)).toThrow(/cannot inspect delivery receipts for PR #42/i);
    });

    it('fails shellPort receipt proof when GraphQL pages repeat a comment id across pages', () => {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const joined = args.join(' ');
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    if (joined.includes('cursor=cursor-2')) {
                        return shellDeliveryReceiptProofResponse(['IC_b'], {
                            totalCount: 3,
                        });
                    }
                    if (joined.includes('cursor=cursor-1')) {
                        return shellDeliveryReceiptProofResponse(['IC_a'], {
                            totalCount: 3,
                            hasNextPage: true,
                            endCursor: 'cursor-2',
                        });
                    }
                    return shellDeliveryReceiptProofResponse(['IC_a'], {
                        totalCount: 3,
                        hasNextPage: true,
                        endCursor: 'cursor-1',
                    });
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(() => port.deliveryReceiptProof(42)).toThrow(/cannot inspect delivery receipts for PR #42/i);
    });

    it('fails merged shellPort recovery without a persisted authority anchor even when GraphQL proves the same-timestamp author receipt stayed unedited', () => {
        const closes = relationshipBody('Closes #2372');
        const effects: string[] = [];
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    if (joined.includes('pr view')) {
                        return JSON.stringify(
                            shellPullRequest(pullRequest({ state: 'MERGED', body: relationshipBody('None.') }))
                        );
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
                    }
                    if (joined.includes('issues/42/comments?per_page=100')) {
                        return JSON.stringify([
                            [
                                {
                                    node_id: 'IC_same_timestamp',
                                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                                    user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                                    created_at: '2026-08-21T00:00:00Z',
                                    updated_at: '2026-08-21T00:00:00Z',
                                },
                            ],
                        ]);
                    }
                    if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                        return shellDeliveryReceiptProofResponse(['IC_same_timestamp']);
                    }
                    if (joined.includes('pulls?state=open')) {
                        return JSON.stringify([[]]);
                    }
                    throw new Error(`unexpected capture: ${joined}`);
                },
                run: () => undefined,
            },
            { primaryRoot }
        );

        try {
            expect(() =>
                deliverPullRequest(42, port, {
                    complete: (issue) => effects.push(`complete:${issue}`),
                })
            ).toThrow(/delivery receipt authority cannot be proven|delivery receipt changed during recovery/i);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }

        expect(effects).toEqual([]);
    }, 30_000);

    it('fails merged shellPort recovery when GraphQL marks a same-timestamp author receipt as edited', () => {
        const closes = relationshipBody('Closes #2372');
        const effects: string[] = [];
        const captures: string[] = [];
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 1, receiptId: 'IC_same_timestamp' }),
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], {
            cwd: primaryRoot,
        });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    captures.push(joined);
                    if (joined.includes('pr view')) {
                        return JSON.stringify(shellPullRequest(pullRequest({ state: 'MERGED', body: closes })));
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
                    }
                    if (joined.includes('issues/42/comments?per_page=100')) {
                        return JSON.stringify([
                            [
                                {
                                    node_id: 'IC_same_timestamp',
                                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                                    user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                                    created_at: '2026-08-21T00:00:00Z',
                                    updated_at: '2026-08-21T00:00:00Z',
                                },
                            ],
                        ]);
                    }
                    if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                        return shellDeliveryReceiptProofResponse(['IC_same_timestamp'], {
                            editedCommentIds: ['IC_same_timestamp'],
                        });
                    }
                    if (joined.includes('pulls?state=open')) {
                        return JSON.stringify([[]]);
                    }
                    throw new Error(`unexpected capture: ${joined}`);
                },
                run: () => undefined,
            },
            { primaryRoot }
        );

        try {
            expect(() =>
                deliverPullRequest(42, port, {
                    complete: (issue) => effects.push(`complete:${issue}`),
                })
            ).toThrow(/delivery receipt authority cannot be proven/i);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
        expect(captures).toEqual([
            expect.stringContaining('pr view 42'),
            expect.stringContaining('mergedBy{__typename'),
            'api --paginate --slurp repos/jcosta33/sourdaw/issues/42/comments?per_page=100',
            expect.stringContaining(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT),
        ]);
        expect(effects).toEqual([]);
    }, 30_000);

    it.each([
        {
            merger: 'foreign',
            shellSnapshot: pullRequest({ state: 'MERGED', mergedByActorNodeId: REVIEWER_BOT_NODE_ID }),
            graphQlMergedBy: { __typename: 'Bot' as const, id: REVIEWER_BOT_NODE_ID },
            expectedError: /merger cannot be verified/,
        },
        {
            merger: 'null',
            shellSnapshot: pullRequest({ state: 'MERGED', mergedByActorNodeId: null }),
            graphQlMergedBy: null,
            expectedError: /merger cannot be verified/,
        },
        {
            merger: 'foreign User',
            shellSnapshot: pullRequest({
                state: 'MERGED',
                mergedByActorNodeId: 'MDQ6VXNlcjk5OTk5OTk=',
            }),
            graphQlMergedBy: { __typename: 'User' as const, id: 'MDQ6VXNlcjk5OTk5OTk=' },
            expectedError: /merger cannot be verified/,
        },
    ])(
        'shellPort refuses $merger merged-by authority before any recovery effect',
        ({ shellSnapshot, graphQlMergedBy, expectedError }) => {
            const effects: string[] = [];
            const port = shellPort('jcosta33/sourdaw', {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    if (joined.includes('pr view')) {
                        return JSON.stringify(shellPullRequest(shellSnapshot));
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql(graphQlMergedBy);
                    }
                    effects.push(`capture:${joined}`);
                    throw new Error(`unexpected recovery read: ${joined}`);
                },
                run: (command, args) => {
                    if (command === 'git' && args[0] === 'fetch') {
                        return;
                    }
                    effects.push(`run:${command}:${args.join(' ')}`);
                },
            });

            expect(() =>
                deliverPullRequest(42, port, {
                    complete: (issue) => effects.push(`complete:${issue}`),
                })
            ).toThrow(expectedError);
            expect(effects).toEqual([]);
        }
    );

    it('fails closed for shellPort merged recovery when current visible v2 authority lacks retained validation, even if REST order would choose Y', () => {
        const bodyX = relationshipBody('Closes #2372');
        const bodyY = relationshipBody('Closes #2373');
        const effects: string[] = [];
        const captures: string[] = [];
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({
                version: 2,
                phase: 'terminal',
                receiptId: 'IC_y',
                receiptBody: deliveryReceiptBody(42, 'head', bodyY, 2373),
            }),
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], {
            cwd: primaryRoot,
        });
        const comment = (id: string, receiptBody: string, createdAt: string) => ({
            node_id: id,
            body: receiptBody,
            user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
            created_at: createdAt,
            updated_at: createdAt,
        });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    captures.push(joined);
                    if (joined.includes('pr view')) {
                        return JSON.stringify(shellPullRequest(pullRequest({ state: 'MERGED' })));
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
                    }
                    if (joined.includes('issues/42/comments?per_page=100')) {
                        return JSON.stringify([
                            [comment('IC_x', deliveryReceiptBody(42, 'head', bodyX, 2372), '2026-08-21T00:00:02Z')],
                            [comment('IC_y', deliveryReceiptBody(42, 'head', bodyY, 2373), '2026-08-21T00:00:01Z')],
                        ]);
                    }
                    if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                        return shellDeliveryReceiptProofResponse(['IC_x', 'IC_y']);
                    }
                    if (joined.includes('pulls?state=open')) {
                        return JSON.stringify([[]]);
                    }
                    throw new Error(`unexpected capture: ${joined}`);
                },
                run: () => undefined,
            },
            { primaryRoot }
        );

        try {
            expect(() =>
                deliverPullRequest(42, port, {
                    complete: (issue) => effects.push(`complete:${issue}`),
                })
            ).toThrow(/delivery receipt authority cannot be proven/i);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }

        expect(captures[0]).toContain('pr view 42');
        expect(captures[1]).toContain('mergedBy{__typename');
        expect(effects).toEqual([]);
    }, 30_000);

    it('ignores legacy v1 persisted authority until shellPort proves the complete stable merged lineage', () => {
        const closes = relationshipBody('Closes #2372');
        const effects: string[] = [];
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 1, receiptId: 'IC_legacy_v1' }),
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], { cwd: primaryRoot });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    if (joined.includes('pr view 42')) {
                        return JSON.stringify(shellPullRequest(pullRequest({ state: 'MERGED', body: closes })));
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
                    }
                    if (joined.includes('issues/42/comments?per_page=100')) {
                        return JSON.stringify([
                            [
                                {
                                    node_id: 'IC_legacy_v1',
                                    body: deliveryReceiptBody(42, 'head', closes, 2372),
                                    user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                                    created_at: '2026-08-21T00:00:00Z',
                                    updated_at: '2026-08-21T00:00:00Z',
                                },
                            ],
                        ]);
                    }
                    if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                        return shellDeliveryReceiptProofResponse(['IC_legacy_v1']);
                    }
                    if (joined.includes('pulls?state=open')) {
                        return JSON.stringify([[]]);
                    }
                    throw new Error(`unexpected capture: ${joined}`);
                },
                run: () => undefined,
            },
            { primaryRoot }
        );

        try {
            deliverPullRequest(42, port, {
                complete: (issue) => effects.push(`complete:${issue}`),
            });
            const freshPort = shellPort(
                'jcosta33/sourdaw',
                { capture: () => expect.fail('unexpected read'), run: () => undefined },
                { primaryRoot }
            );
            expect(freshPort.readDeliveryReceiptAuthority(42)).toEqual({
                phase: 'terminal',
                receiptId: 'IC_legacy_v1',
                receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
                postMergeValidation: persistedPostMergeValidation('head', closes, 2372),
            });
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }

        expect(effects).toEqual(['complete:2372']);
    }, 30_000);

    it('round-trips prepared shellPort authority with a skipped advisory receiptBody and post-merge validation across fresh instances', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const firstPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );
        const secondPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );
        const authority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'skipped'),
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };

        try {
            firstPort.writeDeliveryReceiptAuthority(42, authority);
            expect(secondPort.readDeliveryReceiptAuthority(42)).toEqual(authority);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('fails shellPort authority CAS when the ref changes before the expected-old update', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        const wrapperRoot = mkdtempSync(join(tmpdir(), 'sourdaw-git-wrapper-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const currentAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const nextAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'released',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        };
        const hostileAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'terminal',
            receiptId: 'IC_hostile',
            receiptBody: visibleDeliveryReceiptBody(42, 'hostile-head', closes, 2372, 'successful'),
        };
        const currentOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...currentAuthority }),
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', currentOid], { cwd: primaryRoot });
        const hostileOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...hostileAuthority }),
        }).trim();
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const wrapperPath = join(wrapperRoot, 'git');
        writeFileSync(
            wrapperPath,
            [
                '#!/usr/bin/env bash',
                'set -euo pipefail',
                `real_git=${JSON.stringify(realGit)}`,
                `ref=${JSON.stringify('refs/sourdaw/delivery-receipt/pr-42')}`,
                `replacement=${JSON.stringify(hostileOid)}`,
                `marker=${JSON.stringify(join(wrapperRoot, 'stale-old-swapped'))}`,
                'if [[ "${1:-}" == "update-ref" && "${2:-}" == "--no-deref" && "${3:-}" == "$ref" && ! -e "$marker" ]]; then',
                '  : > "$marker"',
                '  "$real_git" update-ref "$ref" "$replacement"',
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
                { capture: () => expect.fail('unexpected capture'), run: () => undefined },
                { primaryRoot }
            );

            expect(() =>
                port.writeDeliveryReceiptAuthority(42, nextAuthority, {
                    mode: 'present',
                    authority: currentAuthority,
                })
            ).toThrow(/delivery receipt authority could not be stored/i);
            expect(port.readDeliveryReceiptAuthority(42)).toEqual(hostileAuthority);
        } finally {
            process.env.PATH = previousPath;
            removeTemporaryGitRepository(primaryRoot);
            removeTemporaryGitRepository(wrapperRoot);
        }
    }, 30_000);

    it('fails shellPort adapter writes when expectedCurrent mismatches the newer stored authority', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const storedAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const staleExpectedAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_stale',
            receiptBody: visibleDeliveryReceiptBody(42, 'older-head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'older-head',
                headRefName: 'feat/older',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const nextAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'released',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        };
        const firstPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );
        const secondPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            firstPort.writeDeliveryReceiptAuthority(42, storedAuthority);

            expect(() =>
                secondPort.writeDeliveryReceiptAuthority(42, nextAuthority, {
                    mode: 'present',
                    authority: staleExpectedAuthority,
                })
            ).toThrow(/delivery receipt authority could not be stored/i);
            expect(secondPort.readDeliveryReceiptAuthority(42)).toEqual(storedAuthority);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('fails shellPort adapter writes when expected authority must still be absent and a newer authority already exists', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const storedAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const nextAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'released',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
        };
        const firstPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );
        const secondPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            firstPort.writeDeliveryReceiptAuthority(42, storedAuthority);

            expect(() =>
                secondPort.writeDeliveryReceiptAuthority(42, nextAuthority, expectedAbsentDeliveryReceiptAuthority())
            ).toThrow(/delivery receipt authority could not be stored/i);
            expect(secondPort.readDeliveryReceiptAuthority(42)).toEqual(storedAuthority);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('fails shellPort adapter clears when expectedCurrent mismatches the newer stored authority', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const storedAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const staleExpectedAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_stale',
            receiptBody: visibleDeliveryReceiptBody(42, 'older-head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'older-head',
                headRefName: 'feat/older',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const firstPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );
        const secondPort = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            firstPort.writeDeliveryReceiptAuthority(42, storedAuthority);

            expect(() =>
                secondPort.clearDeliveryReceiptAuthority(42, {
                    mode: 'present',
                    authority: staleExpectedAuthority,
                })
            ).toThrow(/delivery receipt authority could not be cleared/i);
            expect(secondPort.readDeliveryReceiptAuthority(42)).toEqual(storedAuthority);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('fails shellPort clear when a hostile authority is recreated after the delete succeeds but before readback', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        const wrapperRoot = mkdtempSync(join(tmpdir(), 'sourdaw-git-wrapper-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const storedAuthority: PersistedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: 'IC_current',
            receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: createHash('sha256').update(closes).digest('hex'),
                trackerTarget: 2372,
            },
        };
        const hostileAuthority = {
            phase: 'terminal',
            receiptId: 'IC_hostile',
            receiptBody: visibleDeliveryReceiptBody(42, 'hostile-head', closes, 2372, 'successful'),
        } satisfies PersistedDeliveryReceiptAuthority;
        const storedOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...storedAuthority }),
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', storedOid], { cwd: primaryRoot });
        const hostileOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...hostileAuthority }),
        }).trim();
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const wrapperPath = join(wrapperRoot, 'git');
        writeFileSync(
            wrapperPath,
            [
                '#!/usr/bin/env bash',
                'set -euo pipefail',
                `real_git=${JSON.stringify(realGit)}`,
                `ref=${JSON.stringify('refs/sourdaw/delivery-receipt/pr-42')}`,
                `replacement=${JSON.stringify(hostileOid)}`,
                `marker=${JSON.stringify(join(wrapperRoot, 'post-delete-recreated'))}`,
                'if [[ "${1:-}" == "update-ref" && "${2:-}" == "--no-deref" && "${3:-}" == "-d" && "${4:-}" == "$ref" && ! -e "$marker" ]]; then',
                '  "$real_git" "$@"',
                '  status=$?',
                '  if [[ "$status" -eq 0 ]]; then',
                '    : > "$marker"',
                '    "$real_git" update-ref "$ref" "$replacement"',
                '  fi',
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
                { capture: () => expect.fail('unexpected capture'), run: () => undefined },
                { primaryRoot }
            );

            expect(() =>
                port.clearDeliveryReceiptAuthority(42, { mode: 'present', authority: storedAuthority })
            ).toThrow(/delivery receipt authority could not be verified/i);
            expect(port.readDeliveryReceiptAuthority(42)).toEqual(hostileAuthority);
        } finally {
            process.env.PATH = previousPath;
            removeTemporaryGitRepository(primaryRoot);
            removeTemporaryGitRepository(wrapperRoot);
        }
    }, 30_000);

    it('fails before merge when a shellPort authority ref changes immediately after the prepared-authority CAS succeeds', () => {
        const head = 'a'.repeat(40);
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        const wrapperRoot = mkdtempSync(join(tmpdir(), 'sourdaw-git-wrapper-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        writeLegacyReviewBundleManifest(primaryRoot, 42, head);
        const hostileAuthority = {
            phase: 'terminal',
            receiptId: 'IC_hostile',
            receiptBody: visibleDeliveryReceiptBody(42, 'hostile-head', closes, 2372, 'successful'),
        } satisfies PersistedDeliveryReceiptAuthority;
        const hostileOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...hostileAuthority }),
        }).trim();
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const wrapperPath = join(wrapperRoot, 'git');
        writeFileSync(
            wrapperPath,
            [
                '#!/usr/bin/env bash',
                'set -euo pipefail',
                `real_git=${JSON.stringify(realGit)}`,
                `ref=${JSON.stringify('refs/sourdaw/delivery-receipt/pr-42')}`,
                `zero=${JSON.stringify('0'.repeat(40))}`,
                `replacement=${JSON.stringify(hostileOid)}`,
                `marker=${JSON.stringify(join(wrapperRoot, 'post-cas-swapped'))}`,
                'if [[ "${1:-}" == "update-ref" && "${2:-}" == "--no-deref" && "${3:-}" == "$ref" && "${5:-}" == "$zero" && ! -e "$marker" ]]; then',
                '  "$real_git" "$@"',
                '  status=$?',
                '  if [[ "$status" -eq 0 ]]; then',
                '    : > "$marker"',
                '    "$real_git" update-ref "$ref" "$replacement"',
                '  fi',
                '  exit "$status"',
                'fi',
                'exec "$real_git" "$@"',
            ].join('\n')
        );
        chmodSync(wrapperPath, 0o755);
        const previousPath = process.env.PATH;
        process.env.PATH = `${wrapperRoot}:${previousPath ?? ''}`;
        const captures: string[] = [];
        const receipts: DeliveryReceiptComment[] = [];

        try {
            const port = shellPort(
                'jcosta33/sourdaw',
                {
                    capture: (command, args) => {
                        const joined = args.join(' ');
                        captures.push(joined);
                        if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                            return liveTargetResponse();
                        }
                        if (joined.includes('pr view 42')) {
                            return JSON.stringify(shellPullRequest(pullRequest({ body: closes, headRefOid: head })));
                        }
                        if (joined.includes('$reviewsBefore:String,$threadsAfter:String')) {
                            return reviewStateResponse(
                                {
                                    nodes: [
                                        {
                                            id: 'PRR_delivery_42_review',
                                            databaseId: 1,
                                            state: 'APPROVED',
                                            submittedAt: '2026-08-21T00:00:00Z',
                                            author: {
                                                id: REVIEWER_BOT_NODE_ID,
                                                login: 'renamed-reviewer[bot]',
                                                __typename: 'Bot',
                                            },
                                            commit: { oid: head },
                                        },
                                        { ...acceptanceReview(), commit: { oid: head } },
                                    ],
                                    hasPreviousPage: false,
                                    startCursor: null,
                                },
                                { nodes: [], hasNextPage: false, endCursor: null },
                                { headRefOid: head }
                            );
                        }
                        if (joined.includes('pulls?state=open')) {
                            return JSON.stringify([[]]);
                        }
                        if (joined === 'api repos/jcosta33/sourdaw --jq .delete_branch_on_merge') {
                            return 'false';
                        }
                        if (joined.includes('issues/42/comments?per_page=100')) {
                            return JSON.stringify([
                                receipts.map((receipt) => ({
                                    node_id: receipt.id,
                                    body: receipt.body,
                                    user: {
                                        node_id: receipt.authorNodeId,
                                        login: receipt.authorLogin,
                                        type: receipt.authorType,
                                    },
                                    created_at: receipt.createdAt,
                                    updated_at: receipt.updatedAt,
                                })),
                            ]);
                        }
                        if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                            return shellDeliveryReceiptProofResponse(receipts.map((receipt) => receipt.id));
                        }
                        if (joined.includes('POST repos/jcosta33/sourdaw/issues/42/comments')) {
                            const body =
                                args.find((argument) => argument.startsWith('body='))?.slice('body='.length) ?? '';
                            const receipt = {
                                id: 'IC_delivery_42_1',
                                body,
                                authorNodeId: AUTHOR_BOT_NODE_ID,
                                authorLogin: 'renamed-author[bot]',
                                authorType: 'Bot',
                                createdAt: '2026-08-21T00:00:00Z',
                                updatedAt: '2026-08-21T00:00:00Z',
                            };
                            receipts.push(receipt);
                            return JSON.stringify({
                                node_id: receipt.id,
                                body: receipt.body,
                                user: {
                                    node_id: receipt.authorNodeId,
                                    login: receipt.authorLogin,
                                    type: receipt.authorType,
                                },
                                created_at: receipt.createdAt,
                                updated_at: receipt.updatedAt,
                            });
                        }
                        if (joined === 'api repos/jcosta33/sourdaw') {
                            return mergeSettings({
                                allow_merge_commit: false,
                                allow_rebase_merge: false,
                                allow_squash_merge: true,
                                delete_branch_on_merge: false,
                            });
                        }
                        if (joined.includes('/merge')) {
                            captures.push('merge-attempted');
                            return JSON.stringify({ merged: true, message: 'merged' });
                        }
                        const gateProvenance = shellGateProvenanceResponse(args, head);
                        if (gateProvenance !== undefined) {
                            return gateProvenance;
                        }
                        if (command === 'git' && args[0] === 'merge-base' && args[1] !== '--is-ancestor') {
                            return args[1] ?? 'base';
                        }
                        const lintLedgerRead = lintLedgerGitRead(command, args);
                        if (lintLedgerRead !== undefined) {
                            return lintLedgerRead;
                        }
                        throw new Error(`unexpected capture: ${joined}`);
                    },
                    run: () => undefined,
                },
                { primaryRoot, reviewPolicy: () => ({ general: false, base: 'base' }) }
            );
            fixtureHeadForPort.set(port, () => head);

            expect(() => deliverPullRequest(42, port)).toThrow(/delivery receipt authority could not be verified/i);
            expect(existsSync(join(wrapperRoot, 'post-cas-swapped'))).toBe(true);
            expect(captures).not.toContain('merge-attempted');
        } finally {
            process.env.PATH = previousPath;
            removeTemporaryGitRepository(primaryRoot);
            removeTemporaryGitRepository(wrapperRoot);
        }
    }, 30_000);

    it.each([
        {
            label: 'empty headRefOid',
            postMergeValidation: {
                headRefOid: '',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: 'a'.repeat(64),
                trackerTarget: 2372,
            },
        },
        {
            label: 'invalid bodySha256',
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: 'not-a-digest',
                trackerTarget: 2372,
            },
        },
        {
            label: 'nonsafe trackerTarget',
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: 'a'.repeat(64),
                trackerTarget: 0,
            },
        },
        {
            label: 'extra nested key',
            postMergeValidation: {
                headRefOid: 'head',
                headRefName: 'feat/gate',
                baseRefName: 'main',
                bodySha256: 'a'.repeat(64),
                trackerTarget: 2372,
                unexpected: true,
            },
        },
    ])(
        'rejects a raw v2 authority ref with malformed nested postMergeValidation: $label',
        { timeout: 30_000 },
        ({ postMergeValidation }) => {
            const closes = relationshipBody('Closes #2372');
            const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
            execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
            const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
                cwd: primaryRoot,
                encoding: 'utf8',
                input: JSON.stringify({
                    version: 2,
                    phase: 'prepared',
                    receiptId: 'IC_malformed_nested',
                    receiptBody: visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'),
                    postMergeValidation,
                }),
            }).trim();
            execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], {
                cwd: primaryRoot,
            });
            const port = shellPort(
                'jcosta33/sourdaw',
                { capture: () => expect.fail('unexpected capture'), run: () => undefined },
                { primaryRoot }
            );

            try {
                expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(/delivery receipt authority is malformed/i);
            } finally {
                removeTemporaryGitRepository(primaryRoot);
            }
        }
    );

    it('rejects a raw v2 authority ref with duplicate top-level receiptId members before JSON.parse collapses them', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: `{"version":2,"phase":"prepared","receiptId":"IC_first","receiptId":"IC_second","receiptBody":${JSON.stringify(visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'))},"postMergeValidation":{"headRefOid":"head","headRefName":"feat/gate","baseRefName":"main","bodySha256":"${createHash('sha256').update(closes).digest('hex')}","trackerTarget":2372}}`,
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], {
            cwd: primaryRoot,
        });
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /duplicate key|delivery receipt authority is malformed/i
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('rejects a raw v2 authority ref with duplicate nested postMergeValidation members before JSON.parse collapses them', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: `{"version":2,"phase":"prepared","receiptId":"IC_nested_duplicate","receiptBody":${JSON.stringify(visibleDeliveryReceiptBody(42, 'head', closes, 2372, 'successful'))},"postMergeValidation":{"headRefOid":"head","headRefOid":"rewritten-head","headRefName":"feat/gate","baseRefName":"main","bodySha256":"${createHash('sha256').update(closes).digest('hex')}","trackerTarget":2372}}`,
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], {
            cwd: primaryRoot,
        });
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /duplicate key|delivery receipt authority is malformed/i
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('rejects an exact symlink delivery receipt authority ref path', () => {
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const ref = 'refs/sourdaw/delivery-receipt/pr-42';
        const refPath = execFileSync('git', ['rev-parse', '--git-path', ref], {
            cwd: primaryRoot,
            encoding: 'utf8',
        }).trim();
        const exactRefPath = join(primaryRoot, refPath);
        const targetPath = join(primaryRoot, 'symlink-target');
        mkdirSync(dirname(exactRefPath), { recursive: true });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({
                version: 2,
                phase: 'terminal',
                receiptId: 'IC_symlink',
                receiptBody: deliveryReceiptBody(42, 'head', relationshipBody('Closes #2372'), 2372),
            }),
        }).trim();
        writeFileSync(targetPath, `${authorityOid}\n`);
        symlinkSync(targetPath, exactRefPath);
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /delivery receipt authority cannot be proven|delivery receipt authority cannot be verified/i
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('rejects a delivery receipt authority ref that becomes symbolic after the path check but before the bound git read', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        const wrapperRoot = mkdtempSync(join(tmpdir(), 'sourdaw-git-wrapper-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const ref = 'refs/sourdaw/delivery-receipt/pr-42';
        const hostileTarget = 'refs/sourdaw/hostile-authority';
        const legitimateAuthority = {
            phase: 'terminal',
            receiptId: 'IC_legitimate',
            receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
        } satisfies PersistedDeliveryReceiptAuthority;
        const hostileAuthority = {
            phase: 'terminal',
            receiptId: 'IC_hostile',
            receiptBody: deliveryReceiptBody(42, 'hostile-head', closes, 2372),
        } satisfies PersistedDeliveryReceiptAuthority;
        const legitimateOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...legitimateAuthority }),
        }).trim();
        const hostileOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...hostileAuthority }),
        }).trim();
        execFileSync('git', ['update-ref', ref, legitimateOid], { cwd: primaryRoot });
        execFileSync('git', ['update-ref', hostileTarget, hostileOid], { cwd: primaryRoot });
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const wrapperPath = join(wrapperRoot, 'git');
        writeFileSync(
            wrapperPath,
            [
                '#!/usr/bin/env bash',
                'set -euo pipefail',
                `real_git=${JSON.stringify(realGit)}`,
                `ref=${JSON.stringify(ref)}`,
                `target=${JSON.stringify(hostileTarget)}`,
                `marker=${JSON.stringify(join(wrapperRoot, 'authority-became-symbolic'))}`,
                'if [[ ! -e "$marker" ]]; then',
                '  if [[ "${1:-}" == "show-ref" && "${2:-}" == "--verify" && "${3:-}" == "--hash" && "${4:-}" == "--" && "${5:-}" == "$ref" ]]; then',
                '    : > "$marker"',
                '    "$real_git" symbolic-ref "$ref" "$target"',
                '  elif [[ "${1:-}" == "for-each-ref" && "${@: -1}" == "$ref" ]]; then',
                '    : > "$marker"',
                '    "$real_git" symbolic-ref "$ref" "$target"',
                '  fi',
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
                { capture: () => expect.fail('unexpected capture'), run: () => undefined },
                { primaryRoot }
            );

            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /delivery receipt authority cannot be proven|delivery receipt authority cannot be verified/i
            );
        } finally {
            process.env.PATH = previousPath;
            removeTemporaryGitRepository(primaryRoot);
            removeTemporaryGitRepository(wrapperRoot);
        }
    }, 30_000);

    it('reads an exact packed delivery receipt authority ref when no loose ref path exists', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authority = {
            phase: 'terminal',
            receiptId: 'IC_packed',
            receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
        } satisfies PersistedDeliveryReceiptAuthority;
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...authority }),
        }).trim();
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', authorityOid], {
            cwd: primaryRoot,
        });
        execFileSync('git', ['pack-refs', '--all', '--prune'], { cwd: primaryRoot });
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(port.readDeliveryReceiptAuthority(42)).toEqual(authority);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('never accepts a packed descendant delivery receipt authority ref when the exact ref does not exist', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const ref = 'refs/sourdaw/delivery-receipt/pr-42';
        const authority = {
            phase: 'terminal',
            receiptId: 'IC_packed_child',
            receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
        } satisfies PersistedDeliveryReceiptAuthority;
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({ version: 2, ...authority }),
        }).trim();
        execFileSync('git', [`update-ref`, `${ref}/child`, authorityOid], {
            cwd: primaryRoot,
        });
        execFileSync('git', ['pack-refs', '--all', '--prune'], { cwd: primaryRoot });
        const refPath = execFileSync('git', ['rev-parse', '--git-path', ref], {
            cwd: primaryRoot,
            encoding: 'utf8',
        }).trim();
        rmSync(join(primaryRoot, refPath), { recursive: true, force: true });
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            try {
                expect(port.readDeliveryReceiptAuthority(42)).toBeUndefined();
            } catch (error) {
                expect(error).toBeInstanceOf(Error);
                expect(String(error)).toMatch(
                    /delivery receipt authority cannot be proven|delivery receipt authority cannot be verified/i
                );
            }
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('rejects an exact loose directory that conflicts with a packed delivery receipt authority ref', () => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const ref = 'refs/sourdaw/delivery-receipt/pr-42';
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({
                version: 2,
                phase: 'terminal',
                receiptId: 'IC_packed_conflict',
                receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
            }),
        }).trim();
        execFileSync('git', ['update-ref', ref, authorityOid], { cwd: primaryRoot });
        execFileSync('git', ['pack-refs', '--all', '--prune'], { cwd: primaryRoot });
        const refPath = execFileSync('git', ['rev-parse', '--git-path', ref], {
            cwd: primaryRoot,
            encoding: 'utf8',
        }).trim();
        mkdirSync(join(primaryRoot, refPath, 'child'), { recursive: true });
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /delivery receipt authority cannot be proven|delivery receipt authority cannot be verified/i
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it.each([
        { label: 'loose', pack: false },
        { label: 'packed', pack: true },
    ])('rejects a $label annotated-tag delivery receipt authority ref', { timeout: 30_000 }, ({ pack }) => {
        const closes = relationshipBody('Closes #2372');
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const authorityOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: primaryRoot,
            encoding: 'utf8',
            input: JSON.stringify({
                version: 2,
                phase: 'terminal',
                receiptId: 'IC_tagged',
                receiptBody: deliveryReceiptBody(42, 'head', closes, 2372),
            }),
        }).trim();
        const tagOid = annotatedBlobTagOid(primaryRoot, authorityOid, pack ? 'delivery-packed' : 'delivery-loose');
        execFileSync('git', ['update-ref', 'refs/sourdaw/delivery-receipt/pr-42', tagOid], { cwd: primaryRoot });
        if (pack) {
            execFileSync('git', ['pack-refs', '--all', '--prune'], { cwd: primaryRoot });
        }
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /delivery receipt authority cannot be proven|delivery receipt authority cannot be verified/i
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    });

    it('rejects an exact broken symlink delivery receipt authority ref path', () => {
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const ref = 'refs/sourdaw/delivery-receipt/pr-42';
        const refPath = execFileSync('git', ['rev-parse', '--git-path', ref], {
            cwd: primaryRoot,
            encoding: 'utf8',
        }).trim();
        const exactRefPath = join(primaryRoot, refPath);
        const targetPath = join(primaryRoot, 'missing-target');
        mkdirSync(dirname(exactRefPath), { recursive: true });
        symlinkSync(targetPath, exactRefPath);
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(() => port.readDeliveryReceiptAuthority(42)).toThrow(
                /delivery receipt authority cannot be proven|delivery receipt authority cannot be verified/i
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('treats an exact delivery receipt authority child-prefix directory as absent', () => {
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const ref = 'refs/sourdaw/delivery-receipt/pr-42';
        const refPath = execFileSync('git', ['rev-parse', '--git-path', ref], {
            cwd: primaryRoot,
            encoding: 'utf8',
        }).trim();
        const exactRefPath = join(primaryRoot, refPath);
        mkdirSync(join(exactRefPath, 'child'), { recursive: true });
        const port = shellPort(
            'jcosta33/sourdaw',
            { capture: () => expect.fail('unexpected capture'), run: () => undefined },
            { primaryRoot }
        );

        try {
            expect(port.readDeliveryReceiptAuthority(42)).toBeUndefined();
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('fails shellPort merged recovery when proof count exceeds the complete REST lineage even if the latest id matches', () => {
        const bodyX = relationshipBody('Closes #2372');
        const effects: string[] = [];
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    if (joined.includes('pr view')) {
                        return JSON.stringify(
                            shellPullRequest(pullRequest({ state: 'MERGED', body: relationshipBody('None.') }))
                        );
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
                    }
                    if (joined.includes('issues/42/comments?per_page=100')) {
                        return JSON.stringify([
                            [
                                {
                                    node_id: 'IC_x',
                                    body: deliveryReceiptBody(42, 'superseded-head', bodyX, 2372),
                                    user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                                    created_at: '2026-08-21T00:00:00Z',
                                    updated_at: '2026-08-21T00:00:00Z',
                                },
                            ],
                        ]);
                    }
                    if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                        return shellDeliveryReceiptProofResponse(['IC_x', 'IC_hidden_y']);
                    }
                    effects.push(`capture:${joined}`);
                    throw new Error(`unexpected capture: ${joined}`);
                },
                run: () => undefined,
            },
            { primaryRoot }
        );

        try {
            expect(() =>
                deliverPullRequest(42, port, {
                    complete: (issue) => effects.push(`complete:${issue}`),
                })
            ).toThrow(/delivery receipt authority cannot be proven|delivery receipt changed during recovery/i);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }

        expect(effects).toEqual([]);
    }, 30_000);

    it('fails shellPort merged recovery when proof latest id differs despite an equal comment count', () => {
        const bodyX = relationshipBody('Closes #2372');
        const effects: string[] = [];
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    const joined = args.join(' ');
                    if (joined.includes('pr view')) {
                        return JSON.stringify(
                            shellPullRequest(pullRequest({ state: 'MERGED', body: relationshipBody('None.') }))
                        );
                    }
                    if (joined.includes('mergedBy{__typename')) {
                        return shellMergedByGraphql({ __typename: 'Bot', id: AUTHOR_BOT_NODE_ID });
                    }
                    if (joined.includes('issues/42/comments?per_page=100')) {
                        return JSON.stringify([
                            [
                                {
                                    node_id: 'IC_x',
                                    body: deliveryReceiptBody(42, 'superseded-head', bodyX, 2372),
                                    user: { node_id: AUTHOR_BOT_NODE_ID, login: 'renamed-author[bot]', type: 'Bot' },
                                    created_at: '2026-08-21T00:00:00Z',
                                    updated_at: '2026-08-21T00:00:00Z',
                                },
                            ],
                        ]);
                    }
                    if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                        return shellDeliveryReceiptProofResponse(['IC_hidden_y']);
                    }
                    effects.push(`capture:${joined}`);
                    throw new Error(`unexpected capture: ${joined}`);
                },
                run: () => undefined,
            },
            { primaryRoot }
        );

        try {
            expect(() =>
                deliverPullRequest(42, port, {
                    complete: (issue) => effects.push(`complete:${issue}`),
                })
            ).toThrow(/delivery receipt authority cannot be proven|delivery receipt changed during recovery/i);
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }

        expect(effects).toEqual([]);
    }, 30_000);

    it('fails shellPort receipt proof when the first GraphQL page already reaches totalCount but still claims another page', () => {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const joined = args.join(' ');
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    return shellDeliveryReceiptProofResponse(['IC_x'], {
                        totalCount: 1,
                        hasNextPage: true,
                        endCursor: 'cursor-1',
                    });
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(() => port.deliveryReceiptProof(42)).toThrow(/cannot inspect delivery receipts for PR #42/i);
    });

    it('fails shellPort receipt proof when a later GraphQL page changes totalCount', () => {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (_command, args) => {
                const joined = args.join(' ');
                if (joined.includes(ORDERED_RECEIPT_PROOF_QUERY_FRAGMENT)) {
                    if (joined.includes('cursor=cursor-1')) {
                        return shellDeliveryReceiptProofResponse(['IC_y'], {
                            totalCount: 3,
                        });
                    }
                    return shellDeliveryReceiptProofResponse(['IC_x'], {
                        totalCount: 2,
                        hasNextPage: true,
                        endCursor: 'cursor-1',
                    });
                }
                throw new Error(`unexpected capture: ${joined}`);
            },
            run: () => undefined,
        });

        expect(() => port.deliveryReceiptProof(42)).toThrow(/cannot inspect delivery receipts for PR #42/i);
    });

    /**
     * The gating set comes from the launcher's environment, not from a file this port reads. Nothing
     * in the snapshot can reach a workflow — no working tree, no checkout, no `git show` — so a port
     * that ran a command to answer this would be reading something the launcher never pinned.
     */
    it('takes the gating set from the launcher environment without reading any file', async () => {
        vi.stubEnv(
            'SOURDAW_TRUSTED_GATE_WORKFLOW',
            JSON.stringify(
                await summarizeGateWorkflow(
                    [
                        'name: Health gates',
                        'jobs:',
                        '  dependency-review:',
                        '    name: Dependency review',
                        '  gate:',
                        '    name: Gate',
                        '    needs: dependency-review',
                    ].join('\n'),
                    parse
                )
            )
        );
        const captures: Array<{ command: string; args: string[] }> = [];
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args) => {
                captures.push({ command, args });
                return '';
            },
            run: () => undefined,
        });

        expect([...port.gateRequiredCheckNames()]).toEqual(['Dependency review']);
        expect(captures).toEqual([]);
    });

    /**
     * `contexts` is a paged connection, so the completeness signal has to be asked for and read.
     * Without it a head whose rollup outgrew one page reads as a shorter, tidier rollup than it is.
     */
    it('asks for the completeness signal alongside the rollup nodes', () => {
        const { captures, port } = rollupPort([{ nodes: rollupNodes([checkRun()]) }]);

        port.headCheckRuns(42, 'head');

        const query = rollupCaptures(captures)[0] ?? '';
        expect(query).toContain('totalCount');
        expect(query).toContain('hasNextPage');
        expect(query).toContain('endCursor');
    });

    it('pages the rollup to completion and keeps every context in order', () => {
        const { captures, port } = rollupPort([
            {
                nodes: rollupNodes([checkRun({ name: 'Lint', conclusion: 'CANCELLED' }), checkRun()], 'PAGE_1'),
                totalCount: 3,
                hasNextPage: true,
                endCursor: 'Y3Vyc29yOjI=',
            },
            { nodes: rollupNodes([checkRun({ name: 'Lint' })], 'PAGE_2'), totalCount: 3 },
        ]);

        expect(port.headCheckRuns(42, 'head')).toEqual([
            { name: 'Lint', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: null },
            { name: 'Gate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: null },
            { name: 'Lint', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: null },
        ]);
        expect(rollupCaptures(captures)).toHaveLength(2);
        expect(rollupCaptures(captures)[0]).not.toContain('cursor=');
        expect(rollupCaptures(captures)[1]).toContain('cursor=Y3Vyc29yOjI=');
    });

    /**
     * The truncation this gate must not reason over: a page that carries fewer nodes than the head
     * actually has. Merging on it would treat absent checks as absent problems.
     */
    it.each([
        {
            label: 'a page that silently stops short of totalCount',
            hasNextPage: false,
            endCursor: null,
            expected: 'Error: cannot read all 19 checks on PR #42: got 1',
        },
        {
            label: 'a page that claims more contexts but hands back no cursor',
            hasNextPage: true,
            endCursor: null,
            expected: 'Error: cannot read all 19 checks on PR #42: cursor did not advance',
        },
    ])('refuses $label', ({ hasNextPage, endCursor, expected }) => {
        const { port } = rollupPort([{ nodes: rollupNodes([checkRun()]), totalCount: 19, hasNextPage, endCursor }]);

        let thrown: unknown;
        try {
            port.headCheckRuns(42, 'head');
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe(expected);
    });

    it('refuses a continuing page that drifts totalCount away from the first declaration', () => {
        const { port } = rollupPort([
            { nodes: rollupNodes([checkRun()]), totalCount: 2, hasNextPage: true, endCursor: 'cursor-1' },
            { nodes: rollupNodes([checkRun({ name: 'Lint' })]), totalCount: 3 },
        ]);

        expect(() => port.headCheckRuns(42, 'head')).toThrow(
            'cannot read all 2 checks on PR #42: rollup totalCount drifted'
        );
    });

    /**
     * `hasNextPage` decides on its own whether another page exists. Without it the reader would page
     * on a cursor GitHub left behind on a finished connection, and a rollup it should have refused as
     * truncated would quietly complete itself from a page it was never told to ask for. Here the
     * first page stops short of `totalCount` and still carries a cursor: reading `hasNextPage` means
     * refusing, ignoring it means merging on a second page that was never offered.
     */
    it('refuses a short page that carries a stale cursor without claiming another page', () => {
        const { captures, port } = rollupPort([
            { nodes: rollupNodes([checkRun()]), totalCount: 2, hasNextPage: false, endCursor: 'Y3Vyc29yOjE=' },
            { nodes: rollupNodes([checkRun({ name: 'Lint' })]), totalCount: 2 },
        ]);

        let thrown: unknown;
        try {
            port.headCheckRuns(42, 'head');
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe('Error: cannot read all 2 checks on PR #42: got 1');
        expect(rollupCaptures(captures)).toHaveLength(1);
    });

    /**
     * A continuing page has to be consumed even when the first page already accounts for the head.
     * Stopping early would let a contradicted or drifting connection hide later evidence from the
     * exact-head receipt.
     */
    it('consumes a terminal empty page even when the first page already accounts for the declared total', () => {
        const { captures, port } = rollupPort([
            {
                nodes: rollupNodes([checkRun(), checkRun({ name: 'Lint' })]),
                totalCount: 2,
                hasNextPage: true,
                endCursor: 'Y3Vyc29yOjI=',
            },
            { nodes: [], totalCount: 2 },
        ]);

        expect(port.headCheckRuns(42, 'head')).toEqual([
            { name: 'Gate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: null },
            { name: 'Lint', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: null },
        ]);
        expect(rollupCaptures(captures)).toHaveLength(2);
    });

    it('refuses a later page that repeats a previously seen rollup node', () => {
        const { port } = rollupPort([
            {
                nodes: [{ __typename: 'CheckRun', id: 'CR_1', ...checkRun() }],
                totalCount: 2,
                hasNextPage: true,
                endCursor: 'cursor-1',
            },
            { nodes: [{ __typename: 'CheckRun', id: 'CR_1', ...checkRun({ name: 'Lint' }) }], totalCount: 2 },
        ]);

        expect(() => port.headCheckRuns(42, 'head')).toThrow(
            'cannot read all 2 checks on PR #42: rollup repeated a node'
        );
    });

    it('refuses a continuing page whose cursor repeats instead of advancing', () => {
        const { port } = rollupPort([
            { nodes: rollupNodes([checkRun()]), totalCount: 3, hasNextPage: true, endCursor: 'cursor-1' },
            {
                nodes: rollupNodes([checkRun({ name: 'Lint' })], 'PAGE_2'),
                totalCount: 3,
                hasNextPage: true,
                endCursor: 'cursor-1',
            },
        ]);

        expect(() => port.headCheckRuns(42, 'head')).toThrow(
            'cannot read all 3 checks on PR #42: cursor did not advance'
        );
    });

    it('records unavailable advisory CI evidence when the rollup connection contradicts its own total', () => {
        const { port, receipts } = fakePort({
            primary: [pullRequest({ mergeStateStatus: 'CLEAN' }), pullRequest({ mergeStateStatus: 'CLEAN' })],
            headCheckRuns: new Error('cannot read all 2 checks on PR #42: rollup totalCount drifted'),
        });

        deliverPullRequest(42, port);

        expect(receipts).toHaveLength(1);
        expect(receipts[0]?.body).toContain('- CI admission: advisory');
        expect(receipts[0]?.body).toContain('- Observed CI state: unavailable');
    });

    it('refuses to guess at an entry matching neither arm', () => {
        const { port } = rollupPort([{ nodes: [{ __typename: 'CheckSuite', name: 'Gate' }] }]);

        expect(() => port.headCheckRuns(42, 'head')).toThrow('cannot read a check on PR #42');
    });

    /**
     * Each page field is proven on its own, against a response valid in the other two. A rollup
     * malformed everywhere at once would pass whichever single guard is left standing, and say
     * nothing about the two that were removed.
     */
    it.each([
        { label: 'a head carrying no rollup at all', contexts: undefined },
        {
            label: 'a rollup that reports no total',
            contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
        {
            label: 'a rollup whose page info carries no completeness signal',
            contexts: { totalCount: 0, pageInfo: { endCursor: null }, nodes: [] },
        },
        {
            label: 'a rollup whose nodes are not a list',
            contexts: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null } },
        },
    ])('refuses to guess at $label', ({ contexts }) => {
        const rollup = contexts === undefined ? null : { contexts };
        const { port } = rollupPort([
            JSON.stringify({ data: { repository: { object: { statusCheckRollup: rollup } } } }),
        ]);

        let thrown: unknown;
        try {
            port.headCheckRuns(42, 'head');
        } catch (error) {
            thrown = error;
        }

        expect(String(thrown)).toBe('Error: cannot read the checks on PR #42');
    });

    it('uses complete GitHub reads and exact-head writes', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const runs: Array<{ command: string; args: string[] }> = [];
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push({ command, args });
                if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                    return liveTargetResponse();
                }
                const joined = args.join(' ');
                if (joined.includes('query=')) {
                    return JSON.stringify({
                        data: {
                            repository: {
                                pullRequest: {
                                    id: 'pull-request-id',
                                    databaseId: 1,
                                    headRefOid: 'head',
                                    reviews: {
                                        nodes: [
                                            {
                                                id: 'review-approved',
                                                databaseId: 1,
                                                state: 'APPROVED',
                                                submittedAt: '2026-08-19T00:00:00Z',
                                                author: {
                                                    id: REVIEWER_BOT_NODE_ID,
                                                    login: 'renamed-reviewer[bot]',
                                                    __typename: 'Bot',
                                                },
                                                commit: { oid: 'head' },
                                            },
                                            acceptanceReview(),
                                        ],
                                        pageInfo: { hasPreviousPage: false, startCursor: null },
                                    },
                                    reviewThreads: {
                                        nodes: [{ id: 'thread-resolved', isResolved: true }],
                                        pageInfo: { hasNextPage: false, endCursor: null },
                                    },
                                },
                            },
                        },
                    });
                }
                if (joined.includes('pulls?state=open')) {
                    return JSON.stringify([
                        [
                            {
                                number: 43,
                                state: 'open',
                                head: { ref: 'feat/child', sha: 'child-head' },
                                base: { ref: 'feat/gate' },
                            },
                        ],
                    ]);
                }
                if (joined.includes('.delete_branch_on_merge')) {
                    return 'false';
                }
                if (joined === 'api repos/jcosta33/sourdaw') {
                    return mergeSettings({
                        allow_merge_commit: true,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                }
                if (joined.includes('/merge')) {
                    return JSON.stringify({ merged: true, message: 'merged' });
                }
                throw new Error(`unexpected capture: ${command} ${joined}`);
            },
            run: (command, args) => runs.push({ command, args }),
        };
        const port = shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture });

        expect(port.reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: 'head',
            latestReviewerReviewDatabaseId: 1,
            latestReviewerStateOnHead: 'APPROVED',
            unresolvedThreads: 0,
        });
        expect(port.dependents('feat/gate')).toEqual([stacked()]);
        expect(port.repositoryDeletesMergedBranches()).toBe(false);
        port.merge(
            42,
            { head: 'a'.repeat(40), main: MEASURED_MAIN },
            false,
            'feat(delivery): committed subject',
            'validated body\n\nsecond paragraph'
        );
        port.retarget(43, 'main');

        expect(
            captures.some(
                (entry) => entry.command === 'gh' && entry.args.includes('--paginate') && entry.args.includes('--slurp')
            )
        ).toBe(true);
        expect(captures).toContainEqual({
            command: 'gh',
            args: [
                'api',
                '--method',
                'PUT',
                'repos/jcosta33/sourdaw/pulls/42/merge',
                '-f',
                `sha=${'a'.repeat(40)}`,
                '-f',
                'merge_method=squash',
                '-f',
                'commit_title=feat(delivery): committed subject',
                '-f',
                'commit_message=validated body\n\nsecond paragraph',
            ],
        });
        expect(runs).toContainEqual({
            command: 'gh',
            args: ['api', '--method', 'PATCH', 'repos/jcosta33/sourdaw/pulls/43', '-f', 'base=main', '--silent'],
        });
    });

    it('reads Gate provenance through complete paginated REST listings for the exact head', () => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return shellGateProvenanceResponse(args) ?? expect.fail(`unexpected capture: ${args.join(' ')}`);
            },
            run: () => expect.fail('reading Gate provenance must not write'),
        };

        expect(shellPort('jcosta33/sourdaw', shell).gateProvenance(42, 'head')).toEqual(cleanGateProvenance('head'));
        expect(captures).toEqual([
            ['api', '--paginate', '--slurp', 'repos/jcosta33/sourdaw/commits/head/statuses?per_page=100'],
            [
                'api',
                '--paginate',
                '--slurp',
                'repos/jcosta33/sourdaw/commits/head/check-runs?check_name=Gate&filter=all&per_page=100',
            ],
            [
                'api',
                '--paginate',
                '--slurp',
                'repos/jcosta33/sourdaw/actions/runs?head_sha=head&event=pull_request&per_page=100',
            ],
            ['api', 'repos/jcosta33/sourdaw/actions/runs/100/attempts/1'],
            ['api', '--paginate', '--slurp', 'repos/jcosta33/sourdaw/actions/runs/100/attempts/1/jobs?per_page=100'],
        ]);
    });

    it.each([
        [
            'a check-run listing shorter than its total',
            (args: string[]) =>
                args.at(-1)?.includes('check-runs')
                    ? JSON.stringify([{ total_count: 2, check_runs: [] }])
                    : shellGateProvenanceResponse(args),
            /check runs is incomplete/,
        ],
        [
            'a workflow-run listing whose total moves between pages',
            (args: string[]) =>
                args.at(-1)?.includes('actions/runs?')
                    ? JSON.stringify([
                          { total_count: 1, workflow_runs: [] },
                          { total_count: 2, workflow_runs: [] },
                      ])
                    : shellGateProvenanceResponse(args),
            /workflow runs changed while it was read/,
        ],
        [
            'an attempt summary for a different attempt',
            (args: string[]) =>
                args.at(-1) === 'repos/jcosta33/sourdaw/actions/runs/100/attempts/1'
                    ? JSON.stringify({ id: 100, run_attempt: 2, conclusion: 'success' })
                    : shellGateProvenanceResponse(args),
            /run 100 attempt 1 is unreadable/,
        ],
        [
            'a commit-status page that is not a list',
            (args: string[]) =>
                args.at(-1)?.includes('/statuses')
                    ? JSON.stringify([{ context: 'Gate' }])
                    : shellGateProvenanceResponse(args),
            /commit statuses are unreadable/,
        ],
    ])('fails closed on %s', (_label, answer, message) => {
        const shell: ShellRunner = {
            capture: (_command, args) => answer(args) ?? expect.fail(`unexpected capture: ${args.join(' ')}`),
            run: () => expect.fail('reading Gate provenance must not write'),
        };

        expect(() => shellPort('jcosta33/sourdaw', shell).gateProvenance(42, 'head')).toThrow(message);
    });

    it('reads a merge commit message exactly as GitHub stores it, trailing newline included', () => {
        const captures: Array<{ command: string; args: string[] }> = [];
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push({ command, args });
                return JSON.stringify('feat: subject (#42)\n\nbody\n');
            },
            run: () => expect.fail('reading a commit message must not write'),
        };

        expect(shellPort('jcosta33/sourdaw', shell).mergeCommitMessage('a'.repeat(40))).toBe(
            'feat: subject (#42)\n\nbody\n'
        );
        expect(captures).toEqual([
            {
                command: 'gh',
                args: ['api', `repos/jcosta33/sourdaw/commits/${'a'.repeat(40)}`, '--jq', '.commit.message | tojson'],
            },
        ]);
    });

    it.each([['not-an-oid'], [JSON.stringify({ message: 'x' })]])(
        'refuses an unreadable merge commit message read (%s)',
        (variant) => {
            const shell: ShellRunner = {
                capture: () => (variant === 'not-an-oid' ? expect.fail('must not read') : variant),
                run: () => expect.fail('reading a commit message must not write'),
            };
            const oid = variant === 'not-an-oid' ? variant : 'a'.repeat(40);

            expect(() => shellPort('jcosta33/sourdaw', shell).mergeCommitMessage(oid)).toThrow(
                /not a commit object id|message is unreadable/
            );
        }
    );

    it.each([
        [
            'uses squash when it is the only enabled method',
            {
                allow_merge_commit: false,
                allow_rebase_merge: false,
                allow_squash_merge: true,
                delete_branch_on_merge: false,
            },
            'squash',
        ],
        [
            'uses squash even when merge commits are enabled',
            {
                allow_merge_commit: true,
                allow_rebase_merge: true,
                allow_squash_merge: true,
                delete_branch_on_merge: false,
            },
            'squash',
        ],
    ])('%s', (_case, settings, expectedMethod) => {
        const { captures, port } = mergePolicyPort(mergeSettings(settings));

        port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false);

        expect(captures).toContainEqual({
            command: 'gh',
            args: ['api', 'repos/jcosta33/sourdaw'],
        });
        expect(captures).toContainEqual({
            command: 'gh',
            args: [
                'api',
                '--method',
                'PUT',
                'repos/jcosta33/sourdaw/pulls/42/merge',
                '-f',
                `sha=${'a'.repeat(40)}`,
                '-f',
                `merge_method=${expectedMethod}`,
            ],
        });
    });

    it.each([
        ['403', 'gh: HTTP 403: Resource not accessible by integration'],
        ['404', 'gh: HTTP 404: Pull request not found'],
        ['405', 'gh: HTTP 405: Base branch policy rejected the merge'],
        ['409', 'gh: HTTP 409: Head SHA changed before merge'],
        ['422', 'gh: HTTP 422: Pull Request is not mergeable'],
    ])('classifies a shell merge HTTP %s refusal as a definitive rejection', (_code, message) => {
        const shell: ShellRunner = {
            capture: (_command, args) => {
                if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                    return liveTargetResponse();
                }
                if (args.join(' ') === 'api repos/jcosta33/sourdaw') {
                    return mergeSettings({
                        allow_merge_commit: false,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                }
                if (args.includes('repos/jcosta33/sourdaw/pulls/42/merge')) {
                    throw new Error(message);
                }
                throw new Error(`unexpected capture: ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        const port = shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture });

        try {
            port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false);
            expect.unreachable();
        } catch (error) {
            expect(error).toBeInstanceOf(DeliveryMergeRejectedError);
            expect(String(error)).toContain(message);
        }
    });

    it.each([
        ['main-moved', 'gh: Base branch was modified. Review and try the merge again. (HTTP 405)', 1],
        ['ambiguous', 'gh: HTTP 405: Base branch policy rejected the merge', 0],
        ['ambiguous', 'gh: HTTP 409: Base branch was modified', 0],
    ] as const)('reads a %s certainty from %j and settles %i write(s)', (certainty, message, settledWrites) => {
        let settled = 0;
        const port = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                        return liveTargetResponse();
                    }
                    return mergeSettings({
                        allow_merge_commit: false,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                },
                run: () => expect.fail('unexpected write'),
            },
            {
                mergeCapture: () => {
                    throw new Error(message);
                },
                markRemoteMutationSettled: () => {
                    settled += 1;
                },
            }
        );

        expect(() => port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false)).toThrow(
            expect.objectContaining({ certainty })
        );
        expect(settled).toBe(settledWrites);
    });

    it('keeps shell merge transport ambiguity as a non-definitive error', () => {
        const shell: ShellRunner = {
            capture: (_command, args) => {
                if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                    return liveTargetResponse();
                }
                if (args.join(' ') === 'api repos/jcosta33/sourdaw') {
                    return mergeSettings({
                        allow_merge_commit: false,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                }
                if (args.includes('repos/jcosta33/sourdaw/pulls/42/merge')) {
                    throw new Error('network timeout');
                }
                throw new Error(`unexpected capture: ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        const port = shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture });

        try {
            port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false);
            expect.unreachable();
        } catch (error) {
            expect(error).not.toBeInstanceOf(DeliveryMergeRejectedError);
            expect(String(error)).toContain('network timeout');
        }
    });

    it('rejects merging when no repository merge method is enabled', () => {
        const { captures, port } = mergePolicyPort(
            mergeSettings({
                allow_merge_commit: false,
                allow_rebase_merge: false,
                allow_squash_merge: false,
                delete_branch_on_merge: false,
            })
        );

        expect(() => port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false)).toThrow(
            /squash merge is not enabled/
        );
        expect(captures).not.toContainEqual(
            expect.objectContaining({ args: expect.arrayContaining(['repos/jcosta33/sourdaw/pulls/42/merge']) })
        );
    });

    it('rejects stacked delivery when merged-branch deletion is enabled before the final merge', () => {
        const head = 'a'.repeat(40);
        const primaryRoot = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-shell-port-'));
        execFileSync('git', ['init', '--quiet'], { cwd: primaryRoot });
        writeLegacyReviewBundleManifest(primaryRoot, 42, head);
        try {
            const { captures, mergeCaptures, port } = stackedDeliveryPort(
                {
                    allow_merge_commit: false,
                    allow_rebase_merge: false,
                    allow_squash_merge: true,
                    delete_branch_on_merge: true,
                },
                primaryRoot
            );
            fixtureHeadForPort.set(port, () => head);

            expect(() => deliverPullRequest(42, port)).toThrow(/automatic merged-branch deletion/);
            expect(captures).toContainEqual({ command: 'gh', args: ['api', 'repos/jcosta33/sourdaw'] });
            expect(mergeCaptures).toHaveLength(0);
            expect(captures).not.toContainEqual(
                expect.objectContaining({ args: expect.arrayContaining(['repos/jcosta33/sourdaw/pulls/42/merge']) })
            );
        } finally {
            removeTemporaryGitRepository(primaryRoot);
        }
    }, 30_000);

    it('rejects malformed repository merge settings', () => {
        let attempted = false;
        const { captures, port } = mergePolicyPort('{"allow_merge_commit":true}', () => {
            attempted = true;
        });

        expect(() => port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false)).toThrow(
            /cannot prove repository merge settings/
        );
        expect(attempted).toBe(false);
        expect(captures).not.toContainEqual(
            expect.objectContaining({ args: expect.arrayContaining(['repos/jcosta33/sourdaw/pulls/42/merge']) })
        );
    });

    it('rejects a failed repository merge-settings query', () => {
        const { captures, port } = mergePolicyPort(new Error('GitHub unavailable'));

        expect(() => port.merge(42, { head: 'a'.repeat(40), main: MEASURED_MAIN }, false)).toThrow(
            /cannot determine repository merge settings: GitHub unavailable/
        );
        expect(captures).not.toContainEqual(
            expect.objectContaining({ args: expect.arrayContaining(['repos/jcosta33/sourdaw/pulls/42/merge']) })
        );
    });

    it.each([
        { authenticated: false, metadata: 'absent' },
        { authenticated: true, metadata: 'absent' },
        { authenticated: false, metadata: 'divergent' },
        { authenticated: true, metadata: 'divergent' },
        { authenticated: false, metadata: 'unreadable' },
        { authenticated: true, metadata: 'unreadable' },
    ])(
        'fetches only main and the pull-request head without reading or changing $metadata metadata (authenticated: $authenticated)',
        ({ authenticated, metadata }) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-source-only-fetch-'));
            const local = join(root, 'local');
            const remote = join(root, 'remote.git');
            const git = (cwd: string, args: string[]) =>
                execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
            const invocations: Array<{ command: string; args: string[] }> = [];
            try {
                mkdirSync(local);
                git(root, ['init', '--bare', '--quiet', remote]);
                git(local, ['init', '--quiet']);
                git(local, ['config', 'user.name', 'Fixture']);
                git(local, ['config', 'user.email', 'fixture@example.test']);
                git(local, ['remote', 'add', 'origin', remote]);
                writeFileSync(join(local, 'file'), 'fixture');
                git(local, ['add', 'file']);
                git(local, ['commit', '--quiet', '-m', 'fixture']);
                const head = git(local, ['rev-parse', 'HEAD']);
                git(local, ['push', '--quiet', 'origin', `${head}:refs/heads/main`, `${head}:refs/heads/feature`]);
                git(local, ['push', '--quiet', 'origin', `${head}:refs/pull/42/head`]);
                // Pushing records tracking refs, which would hide whether the fetch wrote them.
                git(local, ['update-ref', '-d', 'refs/remotes/origin/main']);
                git(local, ['update-ref', '-d', 'refs/remotes/origin/feature']);
                git(local, ['update-ref', 'refs/remotes/origin/stale', head]);
                // The tagged commit is reachable from a fetched branch, so git's default auto-follow would fetch the tag.
                git(local, ['tag', '-a', '-m', 'evidence', 'evidence-tag', head]);
                git(local, ['push', '--quiet', 'origin', 'refs/tags/evidence-tag']);
                git(local, ['tag', '-d', 'evidence-tag']);
                if (metadata !== 'absent') {
                    git(local, ['notes', '--ref=ai', 'add', '-m', 'remote-only', head]);
                    git(local, ['push', '--quiet', 'origin', 'refs/notes/ai:refs/notes/ai']);
                    git(local, ['notes', '--ref=ai', 'add', '-f', '-m', 'local-only', head]);
                    if (metadata === 'unreadable') {
                        const blob = git(local, ['hash-object', '-w', 'file']);
                        git(local, ['update-ref', 'refs/notes/ai', blob]);
                    }
                }
                const snapshot = (cwd: string) =>
                    git(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/notes/', 'refs/agents/']);
                const localBefore = snapshot(local);
                const remoteBefore = snapshot(remote);
                const port = shellPort(
                    'jcosta33/sourdaw',
                    {
                        capture: (command, args) => {
                            if (
                                command !== 'git' ||
                                args.some((arg) => arg.includes('notes') || arg.includes('git-ai'))
                            ) {
                                throw new Error('metadata unavailable');
                            }
                            return git(local, args);
                        },
                        run: (command, args) => {
                            invocations.push({ command, args });
                            expect(command).toBe('git');
                            expect(args.some((arg) => arg.includes('notes') || arg.includes('git-ai'))).toBe(false);
                            const actual = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                            execFileSync(command, actual, { cwd: local, stdio: 'pipe' });
                        },
                    },
                    authenticated ? { gitToken: 'ghs_minted', helperDir: root } : {}
                );

                port.fetch(42);

                const fetches = invocations.filter(({ args }) => args.includes('fetch'));
                expect(fetches).toHaveLength(1);
                const args = fetches[0]?.args ?? [];
                const fetchArgs = [
                    'fetch',
                    '--no-tags',
                    authenticated ? GITHUB_HTTPS_REMOTE : 'origin',
                    '+refs/heads/main:refs/remotes/origin/main',
                    'refs/pull/42/head',
                ];
                if (authenticated) {
                    expect(args[0]).toMatch(/^--git-dir=\//);
                    const gitDir = (args[0] ?? '').slice('--git-dir='.length);
                    expect(relative(realpathSync(local), realpathSync(dirname(gitDir))).startsWith('..')).toBe(true);
                    expect(existsSync(gitDir)).toBe(false);
                    expect(args.slice(1, 4)).toEqual(['-c', 'credential.helper=', '-c']);
                    expect(args[4]).toMatch(/^credential\.helper=!'\//);
                    expect(args.slice(5)).toEqual(fetchArgs);
                    expect(args.join('\0')).not.toContain('ghs_minted');
                } else {
                    expect(args).toEqual(fetchArgs);
                }
                expect(git(local, ['rev-parse', 'refs/remotes/origin/main'])).toBe(head);
                expect(git(local, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/feature'])).toBe('');
                expect(git(local, ['rev-parse', 'refs/remotes/origin/stale'])).toBe(head);
                expect(git(local, ['for-each-ref', 'refs/tags'])).toBe('');
                expect(snapshot(local)).toBe(localBefore);
                expect(snapshot(remote)).toBe(remoteBefore);
                expect(Reflect.has(port, 'syncAuthorshipNotes')).toBe(false);
            } finally {
                removeTemporaryGitRepository(root);
            }
        },
        30_000
    );

    it('propagates the required source fetch failure without inspecting metadata', () => {
        const failure = new Error('source fetch rejected');
        const captures = vi.fn(() => {
            throw new Error('metadata unavailable');
        });
        const runs = vi.fn(() => {
            throw failure;
        });
        const port = shellPort('jcosta33/sourdaw', { capture: captures, run: runs });
        expect(() => port.fetch(42)).toThrow(failure);
        expect(captures).not.toHaveBeenCalled();
        expect(runs).toHaveBeenCalledExactlyOnceWith('git', [
            'fetch',
            '--no-tags',
            'origin',
            '+refs/heads/main:refs/remotes/origin/main',
            'refs/pull/42/head',
        ]);
    });

    it('reads every review page and refuses a later wrong-head reviewer approval', () => {
        const captures: string[][] = [];
        const latestUnrelatedReviews = Array.from({ length: 100 }, (_, index) => ({
            id: `review-unrelated-${index}`,
            databaseId: 100 + index,
            state: 'COMMENTED',
            submittedAt: null,
            author: {
                id: REVIEWER_BOT_NODE_ID,
                login: 'renamed-reviewer[bot]',
                __typename: 'Bot',
            },
            commit: { oid: 'other-head' },
        }));
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push(args);
                if (!args.some((argument) => argument.startsWith('query='))) {
                    throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
                }
                const before = args.find((argument) => argument.startsWith('reviewsBefore='));
                if (before === undefined) {
                    return reviewStateResponse(
                        { nodes: latestUnrelatedReviews, hasPreviousPage: true, startCursor: 'older-reviews' },
                        { nodes: [], hasNextPage: false, endCursor: null }
                    );
                }
                if (before === 'reviewsBefore=older-reviews') {
                    return reviewStateResponse(
                        {
                            nodes: [
                                {
                                    id: 'review-approved',
                                    databaseId: 1,
                                    state: 'APPROVED',
                                    submittedAt: '2026-08-19T00:00:00Z',
                                    author: {
                                        id: REVIEWER_BOT_NODE_ID,
                                        login: 'renamed-reviewer[bot]',
                                        __typename: 'Bot',
                                    },
                                    commit: { oid: 'head' },
                                },
                            ],
                            hasPreviousPage: false,
                            startCursor: null,
                        },
                        { nodes: [], hasNextPage: false, endCursor: null }
                    );
                }
                throw new Error(`unexpected review cursor: ${before}`);
            },
            run: () => undefined,
        };

        expect(shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: 'other-head',
            latestReviewerReviewDatabaseId: null,
            latestReviewerStateOnHead: null,
            unresolvedThreads: 0,
        });
        expect(captures).toHaveLength(4);
        expect(captures[0]?.find((argument) => argument.startsWith('query='))).toContain(
            'reviews(last:100,before:$reviewsBefore)'
        );
        expect(captures[0]).not.toContain('reviewsBefore=older-reviews');
        expect(captures[1]).toContain('reviewsBefore=older-reviews');
        expect(captures[2]).not.toContain('reviewsBefore=older-reviews');
        expect(captures[3]).toContain('reviewsBefore=older-reviews');
    });

    it.each([
        { label: 'null', submittedAt: null },
        { label: 'equal', submittedAt: '2026-08-19T00:00:00Z' },
    ])(
        'uses database id order, not list order, for opposite same-head reviewer states with $label timestamps',
        ({ submittedAt }) => {
            const captures: string[][] = [];
            const shell: ShellRunner = {
                capture: (_command, args) => {
                    captures.push(args);
                    const before = args.find((argument) => argument.startsWith('reviewsBefore='));
                    if (before === undefined) {
                        return reviewStateResponse(
                            {
                                nodes: [
                                    {
                                        id: 'review-listed-last',
                                        databaseId: 1,
                                        state: 'APPROVED',
                                        submittedAt,
                                        author: {
                                            id: REVIEWER_BOT_NODE_ID,
                                            login: 'renamed-reviewer[bot]',
                                            __typename: 'Bot',
                                        },
                                        commit: { oid: 'head' },
                                    },
                                ],
                                hasPreviousPage: true,
                                startCursor: 'older-reviews',
                            },
                            { nodes: [], hasNextPage: false, endCursor: null }
                        );
                    }
                    if (before === 'reviewsBefore=older-reviews') {
                        return reviewStateResponse(
                            {
                                nodes: [
                                    {
                                        id: 'review-greatest-id',
                                        databaseId: 2,
                                        state: 'CHANGES_REQUESTED',
                                        submittedAt,
                                        author: {
                                            id: REVIEWER_BOT_NODE_ID,
                                            login: 'renamed-reviewer[bot]',
                                            __typename: 'Bot',
                                        },
                                        commit: { oid: 'head' },
                                    },
                                ],
                                hasPreviousPage: false,
                                startCursor: null,
                            },
                            { nodes: [], hasNextPage: false, endCursor: null }
                        );
                    }
                    throw new Error(`unexpected review cursor: ${before}`);
                },
                run: () => undefined,
            };

            expect(
                shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
            ).toEqual({
                latestReviewerCommitOid: 'head',
                latestReviewerReviewDatabaseId: null,
                latestReviewerStateOnHead: 'CHANGES_REQUESTED',
                unresolvedThreads: 0,
            });
            expect(captures).toHaveLength(4);
        }
    );

    it('counts unresolved review threads beyond the first page', () => {
        const captures: string[][] = [];
        const firstThreadPage = Array.from({ length: 100 }, (_, index) => ({
            id: `thread-resolved-${index}`,
            isResolved: true,
        }));
        const shell: ShellRunner = {
            capture: (command, args) => {
                captures.push(args);
                if (!args.some((argument) => argument.startsWith('query='))) {
                    throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
                }
                const after = args.find((argument) => argument.startsWith('threadsAfter='));
                const reviews = {
                    nodes: [
                        {
                            id: 'review-approved',
                            databaseId: 1,
                            state: 'APPROVED',
                            submittedAt: '2026-08-19T00:00:00Z',
                            author: {
                                id: REVIEWER_BOT_NODE_ID,
                                login: 'renamed-reviewer[bot]',
                                __typename: 'Bot',
                            },
                            commit: { oid: 'head' },
                        },
                    ],
                    hasPreviousPage: false,
                    startCursor: null,
                };
                if (after === undefined) {
                    return reviewStateResponse(reviews, {
                        nodes: firstThreadPage,
                        hasNextPage: true,
                        endCursor: 'later-threads',
                    });
                }
                if (after === 'threadsAfter=later-threads') {
                    return reviewStateResponse(reviews, {
                        nodes: [{ id: 'thread-unresolved', isResolved: false }],
                        hasNextPage: false,
                        endCursor: null,
                    });
                }
                throw new Error(`unexpected thread cursor: ${after}`);
            },
            run: () => undefined,
        };

        expect(shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: 'head',
            latestReviewerReviewDatabaseId: 1,
            latestReviewerStateOnHead: 'APPROVED',
            unresolvedThreads: 1,
        });
        expect(captures).toHaveLength(4);
        expect(captures[0]?.find((argument) => argument.startsWith('query='))).toContain(
            'reviewThreads(first:100,after:$threadsAfter)'
        );
        expect(captures[0]).not.toContain('threadsAfter=later-threads');
        expect(captures[1]).toContain('threadsAfter=later-threads');
        expect(captures[2]).not.toContain('threadsAfter=later-threads');
        expect(captures[3]).toContain('threadsAfter=later-threads');
    });

    it('trusts two identical complete single-page review-state scans', () => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return reviewStateResponse(
                    {
                        nodes: [
                            {
                                id: 'review-approved',
                                databaseId: 1,
                                state: 'APPROVED',
                                submittedAt: '2026-08-19T00:00:00Z',
                                author: {
                                    id: REVIEWER_BOT_NODE_ID,
                                    login: 'renamed-reviewer[bot]',
                                    __typename: 'Bot',
                                },
                                commit: { oid: 'head' },
                            },
                        ],
                        hasPreviousPage: false,
                        startCursor: null,
                    },
                    {
                        nodes: [{ id: 'thread-unresolved', isResolved: false }],
                        hasNextPage: false,
                        endCursor: null,
                    }
                );
            },
            run: () => undefined,
        };

        expect(shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: 'head',
            latestReviewerReviewDatabaseId: 1,
            latestReviewerStateOnHead: 'APPROVED',
            unresolvedThreads: 1,
        });
        expect(captures).toHaveLength(2);
        expect(captures[0]?.find((argument) => argument.startsWith('query='))).toContain(
            'pullRequest(number:$number){id headRefOid'
        );
        expect(captures[0]?.find((argument) => argument.startsWith('query='))).toContain(
            'nodes{id databaseId state submittedAt'
        );
        expect(captures[0]?.find((argument) => argument.startsWith('query='))).toContain('nodes{id isResolved}');
    });

    it('rejects partial review data carrying nonempty GraphQL errors before trusting an older approval', () => {
        const response = reviewStateResponse(
            {
                nodes: [
                    {
                        id: 'review-approved-older',
                        databaseId: 1,
                        state: 'APPROVED',
                        submittedAt: '2026-08-19T00:00:00Z',
                        author: {
                            id: REVIEWER_BOT_NODE_ID,
                            login: 'renamed-reviewer[bot]',
                            __typename: 'Bot',
                        },
                        commit: { oid: 'head' },
                    },
                    {
                        id: 'review-changes-requested-newer',
                        databaseId: 1,
                        state: 'CHANGES_REQUESTED',
                        submittedAt: '2026-08-20T00:00:00Z',
                        author: null,
                        commit: { oid: 'head' },
                    },
                ],
                hasPreviousPage: false,
                startCursor: null,
            },
            { nodes: [], hasNextPage: false, endCursor: null },
            {},
            [{ message: 'review author could not be resolved' }]
        );
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return response;
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(1);
    });

    it.each(['review', 'thread'] as const)('refuses %s state mutation between complete scans', (connection) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                const secondScan = captures.length === 2;
                return reviewStateResponse(
                    {
                        nodes: [
                            {
                                id: 'review-state',
                                databaseId: 1,
                                state: connection === 'review' && secondScan ? 'CHANGES_REQUESTED' : 'APPROVED',
                                submittedAt: null,
                                author: {
                                    id: REVIEWER_BOT_NODE_ID,
                                    login: 'renamed-reviewer[bot]',
                                    __typename: 'Bot',
                                },
                                commit: { oid: 'head' },
                            },
                        ],
                        hasPreviousPage: false,
                        startCursor: null,
                    },
                    {
                        nodes: [{ id: 'thread-state', isResolved: connection !== 'thread' || !secondScan }],
                        hasNextPage: false,
                        endCursor: null,
                    }
                );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove stable review state for PR #42/);
        expect(captures).toHaveLength(2);
    });

    it.each([
        {
            label: 'pull-request identity',
            identity: { pullRequestId: 'different-pull-request', headRefOid: 'head' },
        },
        { label: 'head', identity: { pullRequestId: 'pull-request-id', headRefOid: 'different-head' } },
    ])('refuses $label drift between complete scans', ({ identity }) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return reviewStateResponse(
                    { nodes: [], hasPreviousPage: false, startCursor: null },
                    { nodes: [], hasNextPage: false, endCursor: null },
                    captures.length === 1 ? undefined : identity
                );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(2);
    });

    it.each([
        {
            label: 'pull-request identity',
            identity: { pullRequestId: 'different-pull-request', headRefOid: 'head' },
        },
        { label: 'head', identity: { pullRequestId: 'pull-request-id', headRefOid: 'different-head' } },
    ])('refuses $label drift between pages', ({ identity }) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return reviewStateResponse(
                    {
                        nodes: [],
                        hasPreviousPage: captures.length === 1,
                        startCursor: captures.length === 1 ? 'older-reviews' : null,
                    },
                    { nodes: [], hasNextPage: false, endCursor: null },
                    captures.length === 1 ? undefined : identity
                );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(2);
    });

    it.each([
        {
            label: 'pull-request identity',
            identity: { pullRequestId: 'different-pull-request', headRefOid: 'head' },
        },
        { label: 'head', identity: { pullRequestId: 'pull-request-id', headRefOid: 'different-head' } },
    ])('refuses $label drift on a later thread page', ({ identity }) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return reviewStateResponse(
                    { nodes: [], hasPreviousPage: false, startCursor: null },
                    {
                        nodes: [],
                        hasNextPage: captures.length === 1,
                        endCursor: captures.length === 1 ? 'later-threads' : null,
                    },
                    captures.length === 1 ? undefined : identity
                );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(2);
        expect(captures[1]).toContain('threadsAfter=later-threads');
    });

    it.each(['review', 'thread'] as const)('refuses %s pagination beyond the page budget', (connection) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                if (captures.length > 1_000) {
                    throw new Error('pagination exceeded its page budget');
                }
                const cursor = `${connection}-cursor-${captures.length}`;
                return connection === 'review'
                    ? reviewStateResponse(
                          { nodes: [], hasPreviousPage: true, startCursor: cursor },
                          { nodes: [], hasNextPage: false, endCursor: null }
                      )
                    : reviewStateResponse(
                          { nodes: [], hasPreviousPage: false, startCursor: null },
                          { nodes: [], hasNextPage: true, endCursor: cursor }
                      );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(1_000);
    });

    it('ignores same-head approvals from a User and a Bot with the wrong immutable actor ID', () => {
        const response = reviewStateResponse(
            {
                nodes: [
                    {
                        id: 'review-user',
                        databaseId: 1,
                        state: 'APPROVED',
                        submittedAt: '2026-08-19T00:00:00Z',
                        author: { login: 'human-reviewer', __typename: 'User' },
                        commit: { oid: 'head' },
                    },
                    {
                        id: 'review-wrong-bot',
                        databaseId: 1,
                        state: 'APPROVED',
                        submittedAt: '2026-08-20T00:00:00Z',
                        author: { id: 'B_wrong-reviewer', login: 'wrong-reviewer[bot]', __typename: 'Bot' },
                        commit: { oid: 'head' },
                    },
                ],
                hasPreviousPage: false,
                startCursor: null,
            },
            { nodes: [], hasNextPage: false, endCursor: null }
        );
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return response;
            },
            run: () => undefined,
        };

        expect(shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: null,
            latestReviewerReviewDatabaseId: null,
            latestReviewerStateOnHead: null,
            unresolvedThreads: 0,
        });
        expect(captures).toHaveLength(2);
    });

    it.each(['review', 'thread'] as const)('refuses a missing %s pagination cursor', (connection) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                return connection === 'review'
                    ? reviewStateResponse(
                          { nodes: [], hasPreviousPage: true },
                          { nodes: [], hasNextPage: false, endCursor: null }
                      )
                    : reviewStateResponse(
                          { nodes: [], hasPreviousPage: false, startCursor: null },
                          { nodes: [], hasNextPage: true }
                      );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(1);
    });

    it.each(['review', 'thread'] as const)('refuses a repeated %s pagination cursor', (connection) => {
        const captures: string[][] = [];
        const shell: ShellRunner = {
            capture: (_command, args) => {
                captures.push(args);
                if (captures.length > 2) {
                    throw new Error('pagination attempted a third read after repeating a cursor');
                }
                return connection === 'review'
                    ? reviewStateResponse(
                          { nodes: [], hasPreviousPage: true, startCursor: 'same-review-cursor' },
                          { nodes: [], hasNextPage: false, endCursor: null }
                      )
                    : reviewStateResponse(
                          { nodes: [], hasPreviousPage: false, startCursor: null },
                          { nodes: [], hasNextPage: true, endCursor: 'same-thread-cursor' }
                      );
            },
            run: () => undefined,
        };

        expect(() =>
            shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')
        ).toThrow(/cannot prove complete review state for PR #42/);
        expect(captures).toHaveLength(2);
        expect(captures[1]).toContain(
            connection === 'review' ? 'reviewsBefore=same-review-cursor' : 'threadsAfter=same-thread-cursor'
        );
    });

    it('accepts a renamed GraphQL reviewer with the immutable reviewer actor ID', () => {
        const shell: ShellRunner = {
            capture: (command, args) => {
                if (args.some((arg) => arg.startsWith('query='))) {
                    return JSON.stringify({
                        data: {
                            repository: {
                                pullRequest: {
                                    id: 'pull-request-id',
                                    databaseId: 1,
                                    headRefOid: 'head',
                                    reviews: {
                                        nodes: [
                                            {
                                                id: 'review-approved',
                                                databaseId: 1,
                                                state: 'APPROVED',
                                                submittedAt: '2026-08-19T00:00:00Z',
                                                author: {
                                                    id: REVIEWER_BOT_NODE_ID,
                                                    login: 'renamed-reviewer',
                                                    __typename: 'Bot',
                                                },
                                                commit: { oid: 'head' },
                                            },
                                        ],
                                        pageInfo: { hasPreviousPage: false, startCursor: null },
                                    },
                                    reviewThreads: {
                                        nodes: [{ id: 'thread-resolved', isResolved: true }],
                                        pageInfo: { hasNextPage: false, endCursor: null },
                                    },
                                },
                            },
                        },
                    });
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        expect(shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: 'head',
            latestReviewerReviewDatabaseId: 1,
            latestReviewerStateOnHead: 'APPROVED',
            unresolvedThreads: 0,
        });
    });

    it('ignores reviewer approvals that target a different commit than the expected head', () => {
        const shell: ShellRunner = {
            capture: (command, args) => {
                if (args.some((arg) => arg.startsWith('query='))) {
                    return JSON.stringify({
                        data: {
                            repository: {
                                pullRequest: {
                                    id: 'pull-request-id',
                                    databaseId: 1,
                                    headRefOid: 'head',
                                    reviews: {
                                        nodes: [
                                            {
                                                id: 'review-wrong-head',
                                                databaseId: 1,
                                                state: 'APPROVED',
                                                submittedAt: '2026-08-19T00:00:00Z',
                                                author: {
                                                    id: REVIEWER_BOT_NODE_ID,
                                                    login: 'renamed-reviewer[bot]',
                                                    __typename: 'Bot',
                                                },
                                                commit: { oid: 'other-head' },
                                            },
                                        ],
                                        pageInfo: { hasPreviousPage: false, startCursor: null },
                                    },
                                    reviewThreads: {
                                        nodes: [{ id: 'thread-resolved', isResolved: true }],
                                        pageInfo: { hasNextPage: false, endCursor: null },
                                    },
                                },
                            },
                        },
                    });
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        };
        expect(shellPort('jcosta33/sourdaw', shell, { mergeCapture: shell.capture }).reviewState(42, 'head')).toEqual({
            latestReviewerCommitOid: 'other-head',
            latestReviewerReviewDatabaseId: null,
            latestReviewerStateOnHead: null,
            unresolvedThreads: 0,
        });
    });

    function rulesetPort(response: string) {
        const port = shellPort('jcosta33/sourdaw', {
            capture: (command, args) => {
                if (args.join(' ') === 'api repos/jcosta33/sourdaw/rules/branches/main') {
                    return response;
                }
                throw new Error(`unexpected capture: ${command} ${args.join(' ')}`);
            },
            run: () => undefined,
        });
        return port;
    }

    /**
     * The caller reads an empty list as "every required check the ruleset names already succeeded",
     * which is only true when the ruleset itself explicitly names zero required checks. A rule that
     * never parsed has said nothing, so it must not be mistaken for that explicit, empty requirement.
     */
    it('refuses to read required status check contexts from a ruleset with no required_status_checks rule', () => {
        const port = rulesetPort(JSON.stringify([{ type: 'pull_request' }]));

        expect(() => port.requiredStatusCheckContexts()).toThrow(
            'branch ruleset for jcosta33/sourdaw carries no required_status_checks rule with a parameters array'
        );
    });

    it('reads an explicit, empty required_status_checks rule as no required contexts', () => {
        const port = rulesetPort(
            JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [] } }])
        );

        expect(port.requiredStatusCheckContexts()).toEqual([]);
    });

    /**
     * `rules/branches/main` aggregates every ruleset that applies to the branch, so two separate
     * `required_status_checks` rules can each name their own contexts. Keeping only the first, as
     * `find` would, silently drops the second rule's requirement.
     */
    it('unions required status check contexts across every required_status_checks rule', () => {
        const port = rulesetPort(
            JSON.stringify([
                { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Gate' }] } },
                { type: 'pull_request' },
                {
                    type: 'required_status_checks',
                    parameters: { required_status_checks: [{ context: 'License' }] },
                },
            ])
        );

        expect(port.requiredStatusCheckContexts()).toEqual(['Gate', 'License']);
    });

    /**
     * A rule that parsed sitting beside one that did not must not let the parsed rule's contexts
     * stand in for the whole read: the union would come back short of the unparsed rule's own
     * contexts while reading as complete, hiding the real reason a BLOCKED head is still waiting.
     */
    it('refuses a union across required_status_checks rules when any one of them has no parameters array', () => {
        const port = rulesetPort(
            JSON.stringify([
                { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Gate' }] } },
                { type: 'required_status_checks' },
            ])
        );

        expect(() => port.requiredStatusCheckContexts()).toThrow(
            'branch ruleset for jcosta33/sourdaw carries a required_status_checks rule with no parameters array'
        );
    });
});

describe('trusted child run', () => {
    it("carries a failing child's stderr in the thrown error so skips name their cause", () => {
        expect(() => run(process.execPath, ['-e', "console.error('trusted-child-boom'); process.exit(1)"])).toThrow(
            /trusted-child-boom/
        );
    }, 30_000);
});

describe('historical delivery receipts', () => {
    it('still parses a canonical v3 receipt that carries a manual test report', () => {
        const head = 'a'.repeat(40);
        const report = {
            head,
            tested: [{ action: 'Replay a saved clip', observed: 'The clip played once', outcome: 'passed' as const }],
            untested: [{ behavior: 'Record physical input', reason: 'This machine has no input device' }],
        };
        const body = composeDeliveryReceipt({
            pullRequest: 42,
            head,
            bodySha256: '0'.repeat(64),
            closingIssue: 2372,
            ciAdmissionMode: 'advisory',
            observedCiState: 'successful',
            schemaVersion: 3,
            manualTestReport: report,
        });

        expect(body).toContain('- Tested Replay a saved clip — Observed The clip played once');
        expect(body).toContain('- Untested Record physical input — This machine has no input device');
        expect(parseDeliveryReceipt(body)).toMatchObject({
            schemaVersion: 3,
            head,
            closingIssue: 2372,
            ciAdmissionMode: 'advisory',
            observedCiState: 'successful',
            manualTestReport: report,
        });
    });
});

describe('delivery while main moves', () => {
    const limitRefusal =
        'PR #42 main moved 7 times during this delivery; run pnpm deliver 42 again when main is quieter';
    const approved: ReviewState = {
        latestReviewerReviewDatabaseId: null,
        latestReviewerStateOnHead: 'APPROVED',
        unresolvedThreads: 0,
    };

    /** A live main the case advances; the ledger proof is clean unless the case replaces it. */
    function movingMain(port: DeliveryPort) {
        let moves = 0;
        let main = MEASURED_MAIN;
        port.liveDeliveryTarget = () => ({ head: 'head', main });
        port.lintLedgerCrossing = (pair) => ({ main: pair.main, mergeBase: 'merge-base', paths: [] });
        return {
            current: () => main,
            move: () => {
                moves += 1;
                main = String(moves).padStart(40, '0');
            },
        };
    }

    /** Refuses the first `refusals` merge requests because main moved under them. */
    function refuseMerges(port: DeliveryPort, refusals: number, move: () => void) {
        const requestedMains: string[] = [];
        const merge = port.merge;
        port.merge = (number, pair, hasDependents, expectedTitle, expectedMessage) => {
            requestedMains.push(pair.main);
            if (requestedMains.length <= refusals) {
                move();
                throw new DeliveryMergeRejectedError('live delivery pair changed before merge', 'main-moved');
            }
            merge(number, pair, hasDependents, expectedTitle, expectedMessage);
        };
        return requestedMains;
    }

    function callsStarting(calls: string[], prefix: string): string[] {
        return calls.filter((call) => call.startsWith(prefix));
    }

    function steadyDelivery(input: FakeInput = {}) {
        return fakePort({ primary: [], steadyPrimary: pullRequest(), dependentSets: [[]], ...input });
    }

    it('proves again when main moves once before the receipt', () => {
        const { port, calls, tracker } = steadyDelivery();
        const main = movingMain(port);
        let proofs = 0;
        port.lintLedgerCrossing = (pair) => {
            proofs += 1;
            if (proofs === 1) {
                main.move();
            }
            return { main: pair.main, mergeBase: 'merge-base', paths: [] };
        };

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain(`PR #42 main moved to ${main.current().slice(0, 10)}; proving again (1 of 6)`);
        expect(callsStarting(calls, 'fetch')).toHaveLength(3);
        expect(callsStarting(calls, 'add-receipt:')).toHaveLength(1);
        expect(callsStarting(calls, 'merge:')).toEqual(['merge:42:head']);
    });

    it.each([1, 3])('re-validates and reuses the receipt when main moves under %i merge request(s)', (refusals) => {
        const { port, calls, tracker, receipts } = steadyDelivery();
        const main = movingMain(port);
        const requestedMains = refuseMerges(port, refusals, main.move);

        deliverPullRequest(42, port, tracker);

        expect(requestedMains).toHaveLength(refusals + 1);
        expect(requestedMains.at(-1)).toBe(main.current());
        expect(callsStarting(calls, 'review:')).toHaveLength(refusals + 2);
        expect(callsStarting(calls, 'delivery-authorization:')).toHaveLength(refusals + 2);
        expect(receipts).toHaveLength(1);
        expect(callsStarting(calls, 'merge:')).toEqual(['merge:42:head']);
    });

    const interruptions: Array<[string, (port: DeliveryPort, move: () => void) => void]> = [
        [
            'a refused merge',
            (port, move) => {
                refuseMerges(port, 1, move);
            },
        ],
        [
            'three refused merges',
            (port, move) => {
                refuseMerges(port, 3, move);
            },
        ],
        ['a move during the final proof', (port, move) => moveDuringFirstFinalProof(port, move)],
    ];

    it.each(interruptions)(
        'merges on a receipt recording the new CI state when it changes with %s',
        (_interruption, interrupt) => {
            const { port, calls, tracker, receipts, persistedReceiptAuthority } = fakePort({
                primary: [pullRequest(), pullRequest()],
                steadyPrimary: pullRequest({ mergeStateStatus: 'UNSTABLE' }),
                dependentSets: [[]],
            });
            const main = movingMain(port);
            const readCheckRuns = port.headCheckRuns;
            let stateChanged = false;
            port.headCheckRuns = (number, head) => {
                const runs = readCheckRuns(number, head);
                return stateChanged ? supersededRunCheckRuns() : runs;
            };
            interrupt(port, () => {
                stateChanged = true;
                main.move();
            });

            deliverPullRequest(42, port, tracker);

            expect(receipts.map((receipt) => receipt.body)).toEqual([
                visibleDeliveryReceiptBody(42, 'head', body, undefined, 'successful'),
                visibleDeliveryReceiptBody(42, 'head', body, undefined, 'unstable'),
            ]);
            expect(callsStarting(calls, 'merge:')).toEqual(['merge:42:head']);
            expect(calls.lastIndexOf('add-receipt:42')).toBeLessThan(calls.indexOf('merge:42:head'));
            expect(persistedReceiptAuthority()).toMatchObject({
                phase: 'terminal',
                receiptId: 'IC_delivery_42_2',
                receiptBody: receipts[1]?.body,
            });
        }
    );

    /** Swaps the head's check runs, so the observed CI state differs while `changed` answers true. */
    function changeObservedCiState(port: DeliveryPort, changed: () => boolean): void {
        const readCheckRuns = port.headCheckRuns;
        port.headCheckRuns = (number, head) => {
            const runs = readCheckRuns(number, head);
            return changed() ? supersededRunCheckRuns() : runs;
        };
    }

    const returnedStateBodies = (['successful', 'unstable', 'successful'] as const).map((state) =>
        visibleDeliveryReceiptBody(42, 'head', body, undefined, state)
    );

    it('merges on the state just read when the CI state changes and then changes back', () => {
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = steadyDelivery();
        const main = movingMain(port);
        let stateChanged = false;
        changeObservedCiState(port, () => stateChanged);
        refuseMerges(port, 2, () => {
            stateChanged = !stateChanged;
            main.move();
        });

        deliverPullRequest(42, port, tracker);

        expect(receipts.map((receipt) => receipt.body)).toEqual(returnedStateBodies);
        expect(callsStarting(calls, 'merge:')).toEqual(['merge:42:head']);
        expect(calls.lastIndexOf('add-receipt:42')).toBeLessThan(calls.indexOf('merge:42:head'));
        expect(persistedReceiptAuthority()).toMatchObject({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_3',
            receiptBody: receipts[2]?.body,
        });
    });

    it('merges on a rerun whose CI state changed back after a refused run posted a second receipt', () => {
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = steadyDelivery();
        let stateChanged = false;
        changeObservedCiState(port, () => stateChanged);
        changeDuringFirstFinalProof(port, () => {
            stateChanged = true;
        });
        const merge = port.merge;
        port.merge = () => {
            throw new DeliveryMergeRejectedError('PR #42 was not merged: merge unavailable');
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/merge unavailable/);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_2',
            receiptBody: receipts[1]?.body,
        });

        stateChanged = false;
        port.merge = merge;
        deliverPullRequest(42, port, tracker);

        expect(receipts.map((receipt) => receipt.body)).toEqual(returnedStateBodies);
        expect(callsStarting(calls, 'merge:')).toEqual(['merge:42:head']);
        expect(persistedReceiptAuthority()).toMatchObject({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_3',
            receiptBody: receipts[2]?.body,
        });
    });

    it('completes on the second receipt when merged after its merge request was refused', () => {
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest(), pullRequest()],
            steadyPrimary: pullRequest({ state: 'MERGED' }),
            dependentSets: [[]],
        });
        const main = movingMain(port);
        let stateChanged = false;
        changeObservedCiState(port, () => stateChanged);
        moveDuringFirstFinalProof(port, () => {
            stateChanged = true;
        });
        const requestedMains = refuseMerges(port, 1, main.move);

        deliverPullRequest(42, port, tracker);

        expect(requestedMains).toHaveLength(1);
        expect(receipts).toHaveLength(2);
        expect(calls).toContain('PR #42 became merged during delivery; repaired 0 dependent(s)');
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        expect(persistedReceiptAuthority()).toMatchObject({
            phase: 'terminal',
            receiptId: 'IC_delivery_42_2',
            receiptBody: receipts[1]?.body,
        });
    });

    it('asks for lock recovery instead of restarting while one of two writes is unanswered', async () => {
        const { port } = steadyDelivery();
        let attempts = 0;
        const boundary = {
            ownerOid: 'owner-oid',
            markRemoteMutationAttempt: () => undefined,
            registerSuccessfulCompletion: () => undefined,
        };

        const delivery = retryDeliveryClassification(
            async (writes) => {
                attempts += 1;
                writes.markRemoteMutationAttempt();
                writes.markRemoteMutationAttempt();
                writes.markRemoteMutationSettled();
                const classified = { kind: 'recovery', workflow: false } as const;
                return classifiedDeliveryPort(42, '/unused', classified, port).liveDeliveryTarget(42);
            },
            boundary,
            42
        );

        await expect(delivery).rejects.toThrow(
            'PR #42 delivery target changed authority; inspect pnpm deliver --recover-lock 42 --owner owner-oid'
        );
        expect(attempts).toBe(1);
    });

    it('refuses before any receipt once main has moved past the limit', () => {
        const { port, calls, tracker } = steadyDelivery();
        const main = movingMain(port);
        let proofs = 0;
        port.lintLedgerCrossing = (pair) => {
            proofs += 1;
            main.move();
            return { main: pair.main, mergeBase: 'merge-base', paths: [] };
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(limitRefusal);
        expect(proofs).toBe(7);
        expect(callsStarting(calls, 'add-receipt:')).toHaveLength(0);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
    });

    it('restores the authority and stops once merge requests pass the limit', () => {
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = steadyDelivery();
        const main = movingMain(port);
        const requestedMains = refuseMerges(port, Number.POSITIVE_INFINITY, main.move);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(limitRefusal);
        expect(requestedMains).toHaveLength(7);
        expect(receipts).toHaveLength(1);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: receipts[0]?.body,
        });
    });

    /** Moves main during the first final proof, which is the second proof of the delivery. */
    function moveDuringFirstFinalProof(port: DeliveryPort, move: () => void): void {
        let proofs = 0;
        port.lintLedgerCrossing = (pair) => {
            proofs += 1;
            if (proofs === 2) {
                move();
            }
            return { main: pair.main, mergeBase: 'merge-base', paths: [] };
        };
    }

    const changesBetweenRounds: Array<[string, FakeInput, RegExp]> = [
        [
            'the approval is withdrawn',
            { reviewStates: [approved, approved, { ...approved, latestReviewerStateOnHead: 'CHANGES_REQUESTED' }] },
            /is not approved/,
        ],
        [
            'a review thread opens',
            { reviewStates: [approved, approved, { ...approved, unresolvedThreads: 1 }] },
            /1 unresolved review thread/,
        ],
        [
            'the title is edited',
            { steadyPrimary: pullRequest({ title: 'feat(delivery): another gate' }) },
            /title changed during delivery/,
        ],
        [
            'the body is edited',
            { steadyPrimary: pullRequest({ body: body.replace('Change.', 'Changed.') }) },
            /body changed during delivery/,
        ],
        [
            'the head is pushed',
            { steadyPrimary: pullRequest({ headRefOid: 'next-head' }) },
            /headRefOid changed during delivery/,
        ],
    ];

    function changedDelivery(input: FakeInput) {
        return fakePort({
            primary: [pullRequest(), pullRequest()],
            steadyPrimary: pullRequest(),
            dependentSets: [[]],
            ...input,
        });
    }

    it.each(changesBetweenRounds)(
        'refuses without merging when %s after a refused merge',
        (_change, input, refusal) => {
            const { port, calls, tracker } = changedDelivery(input);
            const main = movingMain(port);
            const requestedMains = refuseMerges(port, 1, main.move);

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(refusal);
            expect(requestedMains).toHaveLength(1);
            expect(callsStarting(calls, 'add-receipt:')).toHaveLength(1);
            expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        }
    );

    it.each(changesBetweenRounds)(
        'refuses without merging when %s after main moved during the final proof',
        (_change, input, refusal) => {
            const { port, calls, tracker, receipts, persistedReceiptAuthority } = changedDelivery(input);
            const main = movingMain(port);
            moveDuringFirstFinalProof(port, main.move);

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(refusal);
            expect(callsStarting(calls, 'add-receipt:')).toHaveLength(1);
            expect(callsStarting(calls, 'merge:')).toHaveLength(0);
            expect(persistedReceiptAuthority()).toEqual({
                phase: 'prepared',
                receiptId: 'IC_delivery_42_1',
                receiptBody: receipts[0]?.body,
            });
        }
    );

    /** Runs `change` during the first final proof, without moving main. */
    function changeDuringFirstFinalProof(port: DeliveryPort, change: () => void): void {
        port.liveDeliveryTarget = () => ({ head: 'head', main: MEASURED_MAIN });
        moveDuringFirstFinalProof(port, change);
    }

    it('refuses a known dependent whose head changes during the final proof', () => {
        const { port, calls, tracker } = steadyDelivery({ dependentSets: [[stacked()]] });
        const readDependents = port.dependents;
        let changed = false;
        port.dependents = (baseBranch) =>
            changed ? [stacked({ headRefOid: 'next-child-head' })] : readDependents(baseBranch);
        changeDuringFirstFinalProof(port, () => {
            changed = true;
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/stacked PR #43 changed during delivery/);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
    });

    it('refuses a dependent that appears during the final proof', () => {
        const { port, calls, tracker } = steadyDelivery();
        const readDependents = port.dependents;
        let appeared = false;
        port.dependents = (baseBranch) => (appeared ? [stacked()] : readDependents(baseBranch));
        changeDuringFirstFinalProof(port, () => {
            appeared = true;
        });

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/stacked pull-request set changed during delivery/);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
    });

    const receiptChanges: Array<[string, (receipts: DeliveryReceiptComment[]) => void, RegExp]> = [
        [
            'edited',
            (receipts) => {
                receipts[0] = { ...receipts[0]!, updatedAt: '2030-01-01T00:00:00Z' };
            },
            /invalid delivery receipt/,
        ],
        [
            'deleted',
            (receipts) => {
                receipts.splice(0);
            },
            /delivery receipt was not durably verified/,
        ],
    ];

    it.each(receiptChanges)(
        'refuses without merging when the receipt is %s during the final proof',
        (_change, changeReceipts, refusal) => {
            const { port, calls, tracker, receipts } = steadyDelivery();
            changeDuringFirstFinalProof(port, () => {
                changeReceipts(receipts);
            });

            expect(() => deliverPullRequest(42, port, tracker)).toThrow(refusal);
            expect(callsStarting(calls, 'add-receipt:')).toHaveLength(1);
            expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        }
    );

    it('completes through the merged-during-delivery path when merged after main moved during the final proof', () => {
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest(), pullRequest()],
            steadyPrimary: pullRequest({ state: 'MERGED' }),
            dependentSets: [[]],
        });
        const main = movingMain(port);
        moveDuringFirstFinalProof(port, main.move);

        deliverPullRequest(42, port, tracker);

        expect(calls).toContain('PR #42 became merged during delivery; repaired 0 dependent(s)');
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('reads every gate again and merges once after main moved during the final proof', () => {
        const { port, calls, tracker, receipts } = steadyDelivery();
        const main = movingMain(port);
        moveDuringFirstFinalProof(port, main.move);
        const requestedMains = refuseMerges(port, 0, main.move);

        deliverPullRequest(42, port, tracker);

        expect(requestedMains).toEqual([main.current()]);
        expect(callsStarting(calls, 'review:')).toHaveLength(3);
        expect(callsStarting(calls, 'delivery-authorization:')).toHaveLength(3);
        expect(receipts).toHaveLength(1);
        expect(callsStarting(calls, 'merge:')).toEqual(['merge:42:head']);
    });

    it('restores the authority and stops when the limit is reached inside the final proof', () => {
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = steadyDelivery();
        const main = movingMain(port);
        let proofs = 0;
        port.lintLedgerCrossing = (pair) => {
            proofs += 1;
            if (proofs > 1) {
                main.move();
            }
            return { main: pair.main, mergeBase: 'merge-base', paths: [] };
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(limitRefusal);
        expect(proofs).toBe(8);
        expect(callsStarting(calls, 'review:')).toHaveLength(8);
        expect(receipts).toHaveLength(1);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: receipts[0]?.body,
        });
    });

    it('refuses a stacked pull request first seen just before the merge request after main moved', () => {
        const { port, calls, tracker, receipts, persistedReceiptAuthority } = steadyDelivery({
            deletesMergedBranches: true,
        });
        const main = movingMain(port);
        moveDuringFirstFinalProof(port, main.move);
        const readDependents = port.dependents;
        let dependentReads = 0;
        port.dependents = (baseBranch) => {
            dependentReads += 1;
            // Reads one and two precede the receipt; the third is the one just before the merge request.
            return dependentReads === 3 ? [stacked()] : readDependents(baseBranch);
        };

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(
            /automatic merged-branch deletion must be disabled/
        );
        expect(dependentReads).toBe(3);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
        expect(persistedReceiptAuthority()).toEqual({
            phase: 'prepared',
            receiptId: 'IC_delivery_42_1',
            receiptBody: receipts[0]?.body,
            postMergeValidation: expect.objectContaining({ headRefOid: 'head' }),
        });
    });

    it('completes through the merged-during-delivery path when the pull request is merged between rounds', () => {
        const { port, calls, tracker, persistedReceiptAuthority } = fakePort({
            primary: [pullRequest(), pullRequest()],
            steadyPrimary: pullRequest({ state: 'MERGED' }),
            dependentSets: [[]],
        });
        const main = movingMain(port);
        const requestedMains = refuseMerges(port, 1, main.move);

        deliverPullRequest(42, port, tracker);

        expect(requestedMains).toHaveLength(1);
        expect(calls).toContain('PR #42 became merged during delivery; repaired 0 dependent(s)');
        expect(persistedReceiptAuthority()?.phase).toBe('terminal');
    });

    it('refuses a merge by another actor between rounds', () => {
        const { port, tracker } = fakePort({
            primary: [pullRequest(), pullRequest()],
            steadyPrimary: pullRequest({ state: 'MERGED', mergedByActorNodeId: REVIEWER_BOT_NODE_ID }),
            dependentSets: [[]],
        });
        const main = movingMain(port);
        refuseMerges(port, 1, main.move);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(/fresh merge was not performed by the author App/);
    });

    it('dispatches a measurement when the new main crosses a lint ledger', () => {
        const head = 'a'.repeat(40);
        const { port, calls, tracker, receipts } = fakePort({
            primary: [],
            steadyPrimary: pullRequest({ headRefOid: head }),
            dependentSets: [[]],
        });
        const main = movingMain(port);
        port.liveDeliveryTarget = () => ({ head, main: main.current() });
        port.lintLedgerCrossing = (pair) => ({
            main: pair.main,
            mergeBase: 'merge-base',
            paths: pair.main === MEASURED_MAIN ? [] : ['src/a.ts'],
        });
        const requestedMains = refuseMerges(port, 1, main.move);

        expect(() => deliverPullRequest(42, port, tracker)).toThrow(LedgerMeasurementDispatchRequired);
        expect(requestedMains).toEqual([MEASURED_MAIN]);
        expect(receipts).toHaveLength(1);
        expect(callsStarting(calls, 'merge:')).toHaveLength(0);
    });

    type MergeAnswer = 'merged' | 'base-modified' | 'policy';

    const mergeRefusals: Record<Exclude<MergeAnswer, 'merged'>, string> = {
        'base-modified': 'gh: Base branch was modified. Review and try the merge again. (HTTP 405)',
        policy: 'gh: HTTP 405: Base branch policy rejected the merge',
    };
    const lockedHead = 'a'.repeat(40);

    /** Sends the fake's receipt and merge writes through the production shell port and a real lock. */
    function writeThroughShell(
        port: DeliveryPort,
        boundary: {
            markRemoteMutationAttempt: () => void;
            markRemoteMutationSettled?: () => void;
        },
        writes: { answers: MergeAnswer[]; loseReceiptResponse?: boolean }
    ): void {
        const addReceipt = port.addDeliveryReceipt;
        const merge = port.merge;
        const shell = shellPort(
            'jcosta33/sourdaw',
            {
                capture: (_command, args) => {
                    if (args.some((arg) => arg.includes('baseRef{name target{oid}}'))) {
                        return liveTargetResponse(lockedHead, MEASURED_MAIN);
                    }
                    if (args.includes('POST')) {
                        const bodyArgument = args.find((arg) => arg.startsWith('body=')) ?? '';
                        const receipt = addReceipt(42, bodyArgument.slice('body='.length));
                        if (writes.loseReceiptResponse === true) {
                            throw new Error('delivery receipt response was lost');
                        }
                        return JSON.stringify({
                            node_id: receipt.id,
                            body: receipt.body,
                            user: {
                                node_id: receipt.authorNodeId,
                                login: receipt.authorLogin,
                                type: receipt.authorType,
                            },
                            created_at: receipt.createdAt,
                            updated_at: receipt.updatedAt,
                        });
                    }
                    return mergeSettings({
                        allow_merge_commit: false,
                        allow_rebase_merge: false,
                        allow_squash_merge: true,
                        delete_branch_on_merge: false,
                    });
                },
                run: () => expect.fail('unexpected write'),
            },
            {
                mergeCapture: () => {
                    const answer = writes.answers.shift() ?? 'merged';
                    if (answer !== 'merged') {
                        throw new Error(mergeRefusals[answer]);
                    }
                    merge(42, { head: lockedHead, main: MEASURED_MAIN }, false);
                    return JSON.stringify({ merged: true, message: 'merged' });
                },
                markRemoteMutationAttempt: boundary.markRemoteMutationAttempt,
                markRemoteMutationSettled: boundary.markRemoteMutationSettled,
            }
        );
        port.addDeliveryReceipt = shell.addDeliveryReceipt;
        port.merge = shell.merge;
    }

    async function withLockRepository(run: (root: string) => Promise<void>): Promise<void> {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-delivery-moving-main-lock-'));
        initializeDeliveryLockRepository(root);
        const restorePs = writeTrustedPsFixture(root);
        try {
            await run(root);
        } finally {
            restorePs();
            removeTemporaryGitRepository(root);
        }
    }

    function lockedDelivery(input: FakeInput = {}) {
        const delivery = fakePort({
            primary: [],
            steadyPrimary: pullRequest({ headRefOid: lockedHead }),
            dependentSets: [[]],
            ...input,
        });
        delivery.port.liveDeliveryTarget = () => ({ head: lockedHead, main: MEASURED_MAIN });
        return delivery;
    }

    it('releases the lock after an acknowledged receipt and a refusal, and reuses that receipt', async () => {
        await withLockRepository(async (root) => {
            const { port, tracker, receipts, calls } = lockedDelivery({
                reviewStates: [approved, { ...approved, unresolvedThreads: 1 }],
            });
            const { addDeliveryReceipt, merge } = port;
            const deliver = () =>
                withPullRequestDeliveryLock(root, 42, async (boundary) => {
                    // Each invocation writes through its own lock boundary.
                    Object.assign(port, { addDeliveryReceipt, merge });
                    writeThroughShell(port, boundary, { answers: [] });
                    deliverPullRequest(42, port, tracker);
                });

            await expect(deliver()).rejects.toThrow(/unresolved review thread/);
            expect(deliveryLockExists(root, 42)).toBe(false);

            await deliver();

            expect(receipts).toHaveLength(1);
            expect(callsStarting(calls, 'merge:')).toHaveLength(1);
            expect(deliveryLockExists(root, 42)).toBe(false);
        });
    }, 30_000);

    it('keeps the lock when the receipt response is lost, even though the receipt is found', async () => {
        await withLockRepository(async (root) => {
            const { port, tracker, receipts } = lockedDelivery({
                reviewStates: [approved, { ...approved, unresolvedThreads: 1 }],
            });

            await expect(
                withPullRequestDeliveryLock(root, 42, async (boundary) => {
                    writeThroughShell(port, boundary, { answers: [], loseReceiptResponse: true });
                    deliverPullRequest(42, port, tracker);
                })
            ).rejects.toThrow(/unresolved review thread/);

            expect(receipts).toHaveLength(1);
            expect(deliveryLockExists(root, 42)).toBe(true);
        });
    }, 30_000);

    it('keeps the lock when a lost receipt is followed by a base-modified refusal and then another refusal', async () => {
        await withLockRepository(async (root) => {
            const { port, tracker, receipts, calls } = lockedDelivery({
                reviewStates: [approved, approved, { ...approved, unresolvedThreads: 1 }],
            });
            const answers: MergeAnswer[] = ['base-modified'];

            await expect(
                withPullRequestDeliveryLock(root, 42, async (boundary) => {
                    writeThroughShell(port, boundary, { answers, loseReceiptResponse: true });
                    deliverPullRequest(42, port, tracker);
                })
            ).rejects.toThrow(/unresolved review thread/);

            expect(answers).toEqual([]);
            expect(receipts).toHaveLength(1);
            expect(callsStarting(calls, 'merge:')).toHaveLength(0);
            expect(deliveryLockExists(root, 42)).toBe(true);
        });
    }, 30_000);

    it('retries a base-modified refusal from GitHub and merges', async () => {
        await withLockRepository(async (root) => {
            const { port, tracker, receipts, calls } = lockedDelivery();

            await withPullRequestDeliveryLock(root, 42, async (boundary) => {
                writeThroughShell(port, boundary, { answers: ['base-modified'] });
                deliverPullRequest(42, port, tracker);
            });

            expect(receipts).toHaveLength(1);
            expect(callsStarting(calls, 'merge:')).toHaveLength(1);
        });
    }, 30_000);

    it('releases the lock when every merge request is refused as base-modified', async () => {
        await withLockRepository(async (root) => {
            const { port, tracker } = lockedDelivery();
            const answers = Array.from({ length: 7 }, (): MergeAnswer => 'base-modified');

            await expect(
                withPullRequestDeliveryLock(root, 42, async (boundary) => {
                    writeThroughShell(port, boundary, { answers });
                    deliverPullRequest(42, port, tracker);
                })
            ).rejects.toThrow(limitRefusal);

            expect(answers).toEqual([]);
            expect(deliveryLockExists(root, 42)).toBe(false);
        });
    }, 30_000);

    it('stops on another HTTP 405 and keeps the lock', async () => {
        await withLockRepository(async (root) => {
            const { port, tracker, calls } = lockedDelivery();
            const answers: MergeAnswer[] = ['policy', 'merged'];

            await expect(
                withPullRequestDeliveryLock(root, 42, async (boundary) => {
                    writeThroughShell(port, boundary, { answers });
                    deliverPullRequest(42, port, tracker);
                })
            ).rejects.toThrow(/Base branch policy rejected/);

            expect(answers).toEqual(['merged']);
            expect(callsStarting(calls, 'merge:')).toHaveLength(0);
            expect(deliveryLockExists(root, 42)).toBe(true);
        });
    }, 30_000);

    it('keeps the lock when delivery fails after a successful merge', async () => {
        await withLockRepository(async (root) => {
            const closes = relationshipBody('Closes #2372');
            const { port } = lockedDelivery({
                steadyPrimary: pullRequest({ headRefOid: lockedHead, body: closes }),
            });

            await expect(
                withPullRequestDeliveryLock(root, 42, async (boundary) => {
                    writeThroughShell(port, boundary, { answers: [] });
                    deliverPullRequest(42, port, {
                        complete: () => {
                            throw new Error('tracker write failed');
                        },
                    });
                })
            ).rejects.toThrow(/tracker write failed/);

            expect(deliveryLockExists(root, 42)).toBe(true);
        });
    }, 30_000);
});

function deliveredLaneFixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-delivered-lane-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'core.autocrlf', 'input');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.com');
    writeFileSync(join(root, '.gitignore'), '.env\n');
    git('add', '.gitignore');
    git('commit', '--no-gpg-sign', '-m', 'chore: base');
    const head = git('rev-parse', 'HEAD');
    const parent = join(root, '.agents', 'worktrees');
    mkdirSync(parent, { recursive: true });
    const lane = join(parent, 'fix--example');
    const other = join(parent, 'fix--other');
    git('worktree', 'add', '-b', 'fix/example', lane, head);
    git('worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane);
    git('worktree', 'add', '-b', 'fix/other', other, head);
    git('worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, other);
    const prepare = () => {
        const expected = prepareDeliveredLane(
            root,
            pullRequest({
                headRefName: 'fix/example',
                headRefOid: head,
                isCrossRepository: false,
            })
        );
        if (expected === undefined) {
            throw new Error('fixture lane not identified');
        }
        return expected;
    };
    const worktrees = () =>
        parseWorktrees(
            execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], {
                cwd: root,
                encoding: 'utf8',
                env: githubAuthorizationGitEnv(),
            })
        );
    return { root, git, head, parent, lane, other, prepare, worktrees };
}

describe('delivered local lane cleanup', () => {
    it.each([
        'clean',
        'dirty',
        'ignored',
        'changed lock',
        'assume unchanged',
        'skip worktree',
        'detached operation',
        'ambient Git config',
    ] as const)(
        'preserves unrelated work and handles a %s lane',
        (state) => {
            const { root, git, head, parent, lane, other, prepare } = deliveredLaneFixture();
            try {
                if (state === 'ambient Git config') {
                    vi.stubEnv('GIT_CONFIG_COUNT', '1');
                    vi.stubEnv('GIT_CONFIG_KEY_0', 'credential.helper');
                    vi.stubEnv('GIT_CONFIG_VALUE_0', 'fixture-helper');
                }
                const expected = prepare();
                if (state === 'dirty') {
                    writeFileSync(join(lane, 'untracked.txt'), 'keep');
                }
                if (state === 'ignored') {
                    writeFileSync(join(lane, '.env'), 'keep');
                }
                if (state === 'assume unchanged' || state === 'skip worktree') {
                    const flag = state === 'assume unchanged' ? '--assume-unchanged' : '--skip-worktree';
                    git('-C', lane, 'update-index', flag, '.gitignore');
                    writeFileSync(join(lane, '.gitignore'), 'keep');
                }
                if (state === 'detached operation') {
                    const detached = join(parent, 'detached');
                    git('worktree', 'add', '--detach', detached, head);
                    const admin = git('-C', detached, 'rev-parse', '--absolute-git-dir');
                    writeFileSync(join(admin, 'BISECT_START'), 'fix/example');
                }
                if (state === 'changed lock') {
                    git('worktree', 'unlock', lane);
                    git('worktree', 'lock', '--reason', 'foreign', lane);
                }
                let result = 'removed';
                try {
                    removeDeliveredLane(root, expected);
                } catch (error) {
                    result = error instanceof CleanupRefusal ? 'refused' : 'unexpected failure';
                }
                const removed = new Set(['clean', 'ambient Git config']).has(state);
                expect(result).toBe(removed ? 'removed' : 'refused');
                expect(existsSync(lane)).toBe(!removed);
                expect(git('for-each-ref', '--format=%(objectname)', 'refs/heads/fix/example')).toBe(removed ? '' : head);
                expect(existsSync(other)).toBe(true);
                expect(git('rev-parse', 'refs/heads/fix/other')).toBe(head);
            } finally {
                vi.unstubAllEnvs();
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );

    it.each(['remove refused', 'registration dropped'] as const)(
        'retains the branch and folder when removal ends with %s',
        (state) => {
            const { root, git, head, lane, other, prepare, worktrees } = deliveredLaneFixture();
            try {
                const expected = prepare();
                const admin = realpathSync(git('-C', lane, 'rev-parse', '--absolute-git-dir'));
                const commands: string[][] = [];
                const shell = {
                    capture: (_command: string, args: string[], options?: { preserveStdout?: true }) => {
                        commands.push([...args]);
                        if (args[0] === 'worktree' && args[1] === 'remove') {
                            if (state === 'registration dropped') {
                                if (dirname(admin) !== join(root, '.git', 'worktrees')) {
                                    throw new Error('fixture registration is outside the temporary repository');
                                }
                                rmSync(admin, { recursive: true, force: true });
                            }
                            throw new Error('simulated native removal failure');
                        }
                        const output = execFileSync('git', args, {
                            cwd: root,
                            encoding: 'utf8',
                            env: githubAuthorizationGitEnv(),
                        });
                        return options?.preserveStdout ? output : output.trim();
                    },
                };
                let refusal = '';
                try {
                    removeDeliveredLane(root, expected, shell);
                } catch (error) {
                    refusal = error instanceof CleanupRefusal ? error.message : 'unexpected failure';
                }
                const registration = worktrees().find((entry) => entry.path === lane);
                const retained = state === 'remove refused';
                const mutations = commands.filter(
                    (args) =>
                        args[0] === 'update-ref' ||
                        (args[0] === 'worktree' && ['unlock', 'remove', 'lock'].includes(args[1] ?? ''))
                );
                const expectedMutations = [['worktree', 'unlock', lane], ['worktree', 'remove', lane]];
                if (retained) {
                    expectedMutations.push(['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
                }
                expect(refusal).toBe(
                    retained
                        ? 'Git refused worktree removal; inspect the retained worktree and local branch'
                        : 'Git dropped the registration during removal; inspect the remaining folder and local branch'
                );
                expect(mutations).toEqual(expectedMutations);
                expect(registration?.locked ?? false).toBe(retained);
                expect(registration?.lockReason).toBe(retained ? AUTHOR_LOCK_REASON : undefined);
                expect(registration !== undefined).toBe(retained);
                expect(existsSync(lane)).toBe(true);
                expect(git('rev-parse', 'refs/heads/fix/example')).toBe(head);
                expect(existsSync(other)).toBe(true);
                expect(git('rev-parse', 'refs/heads/fix/other')).toBe(head);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        },
        30_000
    );
});
