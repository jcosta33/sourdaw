import { spawnSync } from 'node:child_process';

import { ledgerMeasurementReadShellPort } from '../deliverLedgerMeasurementShell.ts';
import { trustedDeliveryGitEnv } from '../deliveryGit.ts';
import { readLiveDeliveryTarget, type DeliveryPair } from '../deliveryRemoteInspection.ts';
import { readDeliveryReviewAuthorization } from '../deliveryReviewAuthorization.ts';
import { GITHUB_HTTPS_REMOTE, parseJson, REQUIRED_BASE_BRANCH } from '../githubAppIdentity.ts';
import { readGateProvenance } from '../healthGateProvenance.ts';
import { type GitRunner, withIsolatedGitTransport } from '../isolatedGitTransport.ts';
import { readLintLedgerCrossing } from '../lintLedgerCrossing.ts';
import { fail, PR_STATE } from '../prContract.ts';
import { type PullRequestRemoteMutationBoundary } from '../pullRequestMutationLock.ts';
import { readPullRequestReviewState } from '../pullRequestReviewState.ts';

import {
    classifyGithubMergeRejection,
    DeliveryMergeRejectedError,
    type DeliveryPort,
    type ShellRunner,
} from './contracts.ts';
import {
    clearDeliveryReceiptAuthority,
    readDeliveryReceiptAuthority,
    writeDeliveryReceiptAuthority,
} from './delivery-receipt-store.ts';
import { readRequiredStatusCheckContexts } from './gate-provenance.ts';
import { readGateRequiredCheckNames, readGateRequiredSkipAliases } from './gate-required-checks.ts';
import {
    parseRollupPage,
    readDeliveryReceiptProofFromGithub,
    readHeadCheckRuns,
    readMergedByActorNodeId,
    repositoryMergePolicy,
    ROLLUP_QUERY,
    type RollupPage,
    toDeliveryReceiptComment,
    toPullRequestSnapshot,
} from './pull-request-inspection.ts';

const PULL_REQUEST_FIELDS = [
    'number',
    'createdAt',
    'state',
    'isDraft',
    'isCrossRepository',
    'title',
    'body',
    'headRefName',
    'headRefOid',
    'baseRefName',
    'baseRefOid',
    'mergeable',
    'mergeStateStatus',
    'reviewDecision',
    'changedFiles',
    'additions',
    'deletions',
    'mergedBy',
    'mergeCommit',
].join(',');

function commandEnvironment(command: string): NodeJS.ProcessEnv | undefined {
    if (command === 'git') {
        return trustedDeliveryGitEnv();
    }
    return undefined;
}

function capture(command: string, args: string[], options: { trim?: boolean } = {}): string {
    const spawnOptions: { cwd: string; encoding: 'utf8'; shell: false; env?: NodeJS.ProcessEnv } = {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: false,
    };
    const env = commandEnvironment(command);
    if (env !== undefined) {
        spawnOptions.env = env;
    }
    const result = spawnSync(command, args, spawnOptions);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(result.stderr.trim() || `${command} failed with exit ${result.status ?? 'signal'}`);
    }
    return options.trim === false ? result.stdout : result.stdout.trim();
}

export function run(command: string, args: string[]): void {
    const spawnOptions: {
        cwd: string;
        stdio: ['inherit', 'inherit', 'pipe'];
        maxBuffer: number;
        shell: false;
        env?: NodeJS.ProcessEnv;
    } = {
        cwd: process.cwd(),
        // Capture stderr so a failing child names its own failure.
        stdio: ['inherit', 'inherit', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        shell: false,
    };
    const env = commandEnvironment(command);
    if (env !== undefined) {
        spawnOptions.env = env;
    }
    const result = spawnSync(command, args, spawnOptions);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.stderr.length > 0) {
        console.error(result.stderr.toString().trim());
    }
    if (result.status !== 0) {
        const stderr = result.stderr.toString().trim();
        if (stderr !== '') {
            throw new Error(`${command} failed with exit ${result.status ?? 'signal'}: ${stderr}`);
        }
        throw new Error(`${command} failed with exit ${result.status ?? 'signal'}`);
    }
}

const MERGEABILITY_WAIT_MS = 3_000;

function waitForMergeability(): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, MERGEABILITY_WAIT_MS);
}

function fetchRemote(number: number, shell: ShellRunner, options: { gitToken?: string; helperDir?: string }): void {
    const fetchArgs = [
        'fetch',
        '--no-tags',
        options.gitToken === undefined ? 'origin' : GITHUB_HTTPS_REMOTE,
        `+refs/heads/${REQUIRED_BASE_BRANCH}:refs/remotes/origin/${REQUIRED_BASE_BRANCH}`,
        `refs/pull/${number}/head`,
    ];
    if (options.gitToken !== undefined) {
        const helperDir = options.helperDir ?? fail('authenticated git fetch requires a credential helper directory');
        const repository: GitRunner = {
            capture: (args) => shell.capture('git', args),
            run: (args) => shell.run('git', args),
        };
        withIsolatedGitTransport(repository, { token: options.gitToken, helperDir }, (transport) => {
            transport.run(fetchArgs);
        });
    } else {
        shell.run('git', fetchArgs);
    }
}

function readRollupPage(
    number: number,
    headRefOid: string,
    cursor: string | null,
    owner: string,
    name: string,
    shell: ShellRunner
): RollupPage {
    const args = [
        'api',
        'graphql',
        '-f',
        `query=${ROLLUP_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-f',
        `oid=${headRefOid}`,
    ];
    if (cursor !== null) {
        args.push('-f', `cursor=${cursor}`);
    }
    return parseRollupPage(shell.capture('gh', args), number);
}

function readPullRequest(
    number: number,
    repository: string,
    owner: string,
    name: string,
    shell: ShellRunner
): ReturnType<typeof toPullRequestSnapshot> {
    const snapshot = toPullRequestSnapshot(
        shell.capture('gh', ['pr', 'view', String(number), '--repo', repository, '--json', PULL_REQUEST_FIELDS]),
        number
    );
    if (snapshot.state !== PR_STATE.MERGED) {
        return snapshot;
    }
    return {
        ...snapshot,
        mergedByActorNodeId: readMergedByActorNodeId(number, { owner, name }, shell),
    };
}

function readDependents(repository: string, baseBranch: string, shell: ShellRunner) {
    const pages = parseJson<
        Array<
            Array<{
                number: number;
                state: string;
                head: { ref: string; sha: string };
                base: { ref: string };
            }>
        >
    >(
        shell.capture('gh', [
            'api',
            '--paginate',
            '--slurp',
            `repos/${repository}/pulls?state=open&base=${encodeURIComponent(baseBranch)}&per_page=100`,
        ]),
        'stacked pull-request query'
    );
    return pages.flat().map((pullRequest) => ({
        number: pullRequest.number,
        state: pullRequest.state.toUpperCase(),
        headRefName: pullRequest.head.ref,
        headRefOid: pullRequest.head.sha,
        baseRefName: pullRequest.base.ref,
    }));
}

function readMergeCommitMessage(repository: string, oid: string, shell: ShellRunner): string {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
        fail(`merge commit ${oid} is not a commit object id`);
    }
    const message = parseJson<unknown>(
        shell.capture('gh', ['api', `repos/${repository}/commits/${oid}`, '--jq', '.commit.message | tojson']),
        `merge commit ${oid} message`
    );
    if (typeof message !== 'string') {
        fail(`merge commit ${oid} message is unreadable`);
    }
    return message;
}

function mergePullRequest(
    number: number,
    pair: DeliveryPair,
    hasDependents: boolean,
    expectedTitle: string | undefined,
    expectedMessage: string | undefined,
    repository: string,
    shell: ShellRunner,
    options: {
        mergeCapture?: ShellRunner['capture'];
        markRemoteMutationAttempt?: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'];
        markRemoteMutationSettled?: PullRequestRemoteMutationBoundary['markRemoteMutationSettled'];
    },
    liveDeliveryTarget: (number: number) => DeliveryPair
): void {
    const policy = repositoryMergePolicy(repository, shell);
    if (hasDependents && policy.deletesMergedBranches) {
        fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
    }
    const mergeCapture = options.mergeCapture ?? fail('author-authenticated merge runner is required');
    const actual = liveDeliveryTarget(number);
    const pairChanged = 'live delivery pair changed before merge';
    if (actual.head !== pair.head) {
        throw new DeliveryMergeRejectedError(pairChanged);
    }
    if (actual.main !== pair.main) {
        throw new DeliveryMergeRejectedError(pairChanged, 'main-moved');
    }
    options.markRemoteMutationAttempt?.();
    const mergeArgs = [
        'api',
        '--method',
        'PUT',
        `repos/${repository}/pulls/${number}/merge`,
        '-f',
        `sha=${pair.head}`,
        '-f',
        `merge_method=${policy.method}`,
    ];
    if (expectedTitle !== undefined) {
        mergeArgs.push('-f', `commit_title=${expectedTitle}`);
    }
    if (expectedMessage !== undefined) {
        mergeArgs.push('-f', `commit_message=${expectedMessage}`);
    }
    let response: string;
    try {
        response = mergeCapture('gh', mergeArgs);
    } catch (error) {
        const rejection = classifyGithubMergeRejection(number, error);
        if (rejection?.certainty === 'main-moved') {
            options.markRemoteMutationSettled?.();
        }
        if (rejection !== undefined) {
            throw rejection;
        }
        throw error;
    }
    const result = parseJson<{ merged: boolean; message: string }>(response, 'merge request');
    if (!result.merged) {
        throw new DeliveryMergeRejectedError(`PR #${number} was not merged: ${result.message}`, 'definitive-no-merge');
    }
}

function retargetPullRequest(
    number: number,
    baseBranch: string,
    repository: string,
    shell: ShellRunner,
    options: {
        markRemoteMutationAttempt?: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'];
    }
): void {
    options.markRemoteMutationAttempt?.();
    shell.run('gh', [
        'api',
        '--method',
        'PATCH',
        `repos/${repository}/pulls/${number}`,
        '-f',
        `base=${baseBranch}`,
        '--silent',
    ]);
}

function readDeliveryReceipts(number: number, repository: string, shell: ShellRunner) {
    const pages = parseJson<unknown>(
        shell.capture('gh', [
            'api',
            '--paginate',
            '--slurp',
            `repos/${repository}/issues/${number}/comments?per_page=100`,
        ]),
        `delivery receipts for PR #${number}`
    );
    if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) {
        fail(`cannot inspect delivery receipts for PR #${number}`);
    }
    const comments = pages.flat().map(toDeliveryReceiptComment);
    if (new Set(comments.map((comment) => comment.id)).size !== comments.length) {
        fail(`duplicate comment identity on PR #${number}`);
    }
    return comments;
}

function addDeliveryReceipt(
    number: number,
    body: string,
    repository: string,
    shell: ShellRunner,
    options: {
        markRemoteMutationAttempt?: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'];
        markRemoteMutationSettled?: PullRequestRemoteMutationBoundary['markRemoteMutationSettled'];
    }
) {
    options.markRemoteMutationAttempt?.();
    const receipt = toDeliveryReceiptComment(
        parseJson<unknown>(
            shell.capture('gh', [
                'api',
                '--method',
                'POST',
                `repos/${repository}/issues/${number}/comments`,
                '-f',
                `body=${body}`,
            ]),
            `delivery receipt for PR #${number}`
        )
    );
    options.markRemoteMutationSettled?.();
    return receipt;
}

export function shellPort(
    repository: string,
    shell: ShellRunner = { capture, run },
    options: {
        mergeCapture?: ShellRunner['capture'];
        gitToken?: string;
        helperDir?: string;
        primaryRoot?: string;
        markRemoteMutationAttempt?: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'];
        markRemoteMutationSettled?: PullRequestRemoteMutationBoundary['markRemoteMutationSettled'];
        reviewPolicy?: (head: string) => { general: boolean; base: string };
    } = {}
): DeliveryPort {
    const [owner, name] = repository.split('/');
    if (owner === undefined || name === undefined) {
        fail(`invalid GitHub repository: ${repository}`);
    }
    const primaryRoot = options.primaryRoot ?? process.cwd();
    const liveDeliveryTarget = (number: number) => readLiveDeliveryTarget(number, { owner, name }, shell);

    return {
        fetch: (number) => fetchRemote(number, shell, options),
        waitForMergeability,
        liveDeliveryTarget,
        lintLedgerCrossing: (pair) =>
            readLintLedgerCrossing((args) => shell.capture('git', args, { trim: false }), pair.main, pair.head),
        ...ledgerMeasurementReadShellPort(repository, shell),
        pullRequest: (number) => readPullRequest(number, repository, owner, name, shell),
        gateProvenance: (number, headRefOid) => readGateProvenance(repository, number, headRefOid, shell),
        headCheckRuns: (number, headRefOid) =>
            readHeadCheckRuns(number, (cursor) => readRollupPage(number, headRefOid, cursor, owner, name, shell)),
        gateRequiredCheckNames: () => readGateRequiredCheckNames(),
        gateRequiredSkipAliases: () => readGateRequiredSkipAliases(),
        requiredStatusCheckContexts: () => readRequiredStatusCheckContexts(repository, shell),
        reviewState: (number, expectedHead) =>
            readPullRequestReviewState(number, expectedHead, repository, (args) => shell.capture('gh', args)),
        reviewBundleDeliveryAuthorization: (number, head) =>
            readDeliveryReviewAuthorization(primaryRoot, number, head, shell.capture, options.reviewPolicy),
        dependents: (baseBranch) => readDependents(repository, baseBranch, shell),
        repositoryDeletesMergedBranches: () =>
            shell.capture('gh', ['api', `repos/${repository}`, '--jq', '.delete_branch_on_merge']) === 'true',
        mergeCommitMessage: (oid) => readMergeCommitMessage(repository, oid, shell),
        merge: (number, pair, hasDependents, expectedTitle, expectedMessage) =>
            mergePullRequest(
                number,
                pair,
                hasDependents,
                expectedTitle,
                expectedMessage,
                repository,
                shell,
                options,
                liveDeliveryTarget
            ),
        retarget: (number, baseBranch) => retargetPullRequest(number, baseBranch, repository, shell, options),
        // REST issue comments are returned in ascending comment-ID order. Pagination, flattening,
        // and filtering preserve that immutable order; receipt authority must never sort by time.
        deliveryReceipts: (number) => readDeliveryReceipts(number, repository, shell),
        deliveryReceiptProof: (number) => readDeliveryReceiptProofFromGithub(number, { owner, name }, shell),
        addDeliveryReceipt: (number, body) => addDeliveryReceipt(number, body, repository, shell, options),
        readDeliveryReceiptAuthority: (number) => readDeliveryReceiptAuthority(primaryRoot, number),
        writeDeliveryReceiptAuthority: (number, authority, expectedCurrent) =>
            writeDeliveryReceiptAuthority(primaryRoot, number, authority, expectedCurrent),
        clearDeliveryReceiptAuthority: (number, expectedCurrent) =>
            clearDeliveryReceiptAuthority(primaryRoot, number, expectedCurrent),
        log: (message) => console.log(message),
    };
}
