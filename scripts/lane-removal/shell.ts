import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { assertRequiredRepository, resolvePrimaryRoot } from '../githubAppIdentity.ts';
import { laneIsActive } from '../laneActivity.ts';
import {
    absentLaneIndexIsDirty,
    administrationDirectory,
    folderIsAbsent,
    runningOperation,
    worktreeCheckoutViolation,
} from '../laneOperationProbe.ts';
import { fetchOrAcceptCompletedFetch } from '../laneRemovalFetch.ts';
import { shellFailedRemovalOwnershipPort } from '../laneRemovalOwnership.ts';
import { clearGuardFailureReceipt } from '../resourceGuard.ts';
import {
    mergedTimestamp,
    readPullRequestComments,
    readPullRequestStateEvents,
    readReplacementPullRequest,
    restPullRequestState,
} from '../supersessionReceipt.ts';

import {
    type LaneStrandPort,
    type PullRequest,
    type ShellCaptureOptions,
    type ShellRunner,
    fail,
    refuse,
} from './contracts.ts';
import { listIgnored } from './disposable.ts';
import { STRAND_RECEIPTS_DIR } from './strand.ts';
import { parseWorktrees } from './targets.ts';

function assertCaptureCommand(command: string, options?: ShellCaptureOptions): boolean {
    const inspection = command === 'lsof' || command === 'ps';
    if (options?.processClock !== undefined && command !== 'ps') {
        fail('fixed process clock requires ps inspection');
    }
    if (options?.onInspectorPid !== undefined && (command !== 'ps' || process.platform !== 'darwin')) {
        fail('inspector identity requires Darwin ps inspection');
    }
    if (options?.unmatchedProcesses !== undefined && command !== 'lsof') {
        fail('unmatched process selection requires lsof inspection');
    }
    return inspection;
}

function captureExecutable(command: string, inspection: boolean): string {
    if (process.platform !== 'darwin' || !inspection) {
        return command;
    }
    if (command === 'lsof') {
        return '/usr/sbin/lsof';
    }
    return '/bin/ps';
}

export function capture(command: string, args: string[], options?: ShellCaptureOptions): string {
    const inspection = assertCaptureCommand(command, options);
    const executable = captureExecutable(command, inspection);
    const result = spawnSync(executable, args, {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: false,
        maxBuffer: 64 * 1024 * 1024,
        timeout: inspection ? 5_000 : undefined,
        env: options?.processClock === 'utc' ? { ...process.env, LC_ALL: 'C', TZ: 'UTC' } : undefined,
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    // lsof exits 1 without a diagnostic when a -p selection matches no readable process. The caller
    // that allows it must prove each unmatched process gone.
    const unmatched = options?.unmatchedProcesses === 'allowed' && result.status === 1 && result.stderr === '';
    if (result.status !== 0 && !unmatched) {
        throw new Error(result.stderr.trim() || `${command} failed with exit ${result.status ?? 'signal'}`);
    }
    if (inspection && result.stderr.trim() !== '') {
        fail(
            `open-file inspection was incomplete: ${command} emitted diagnostics; preserve the lane until inspection completes without diagnostics`
        );
    }
    if (options?.onInspectorPid !== undefined) {
        if (!Number.isSafeInteger(result.pid) || result.pid <= 0) {
            fail('open-file process inspection was incomplete');
        }
        options.onInspectorPid(result.pid);
    }
    return options?.preserveStdout === true ? result.stdout : result.stdout.trim();
}

function run(command: string, args: string[]): void {
    const result = spawnSync(command, args, { cwd: process.cwd(), stdio: 'inherit', shell: false });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(`${command} failed with exit ${result.status ?? 'signal'}`);
    }
}

function parseJson(value: string, label: string): unknown {
    try {
        return JSON.parse(value);
    } catch (error) {
        throw new Error(`${label} returned invalid JSON`, { cause: error });
    }
}

type RestPullRequestPage = {
    number: number;
    state?: unknown;
    draft: boolean;
    head: { ref: string; sha: string; repo: { full_name: string } | null };
    base?: { ref?: string | null } | null;
    merged_at?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRestPullRequestHead(value: unknown): value is RestPullRequestPage['head'] {
    if (!isRecord(value)) {
        return false;
    }
    const repo = value.repo;
    return (
        typeof value.ref === 'string' &&
        typeof value.sha === 'string' &&
        (repo === null || (isRecord(repo) && typeof repo.full_name === 'string'))
    );
}

function isOptionalString(value: unknown): boolean {
    return value === undefined || value === null || typeof value === 'string';
}

function isRestPullRequestBase(value: unknown): value is RestPullRequestPage['base'] {
    return value === undefined || value === null || (isRecord(value) && isOptionalString(value.ref));
}

function isRestPullRequestPage(value: unknown): value is RestPullRequestPage {
    if (!isRecord(value)) {
        return false;
    }
    return (
        typeof value.number === 'number' &&
        isOptionalString(value.state) &&
        typeof value.draft === 'boolean' &&
        isRestPullRequestHead(value.head) &&
        isRestPullRequestBase(value.base)
    );
}

function restPullRequestPages(raw: string, label: string): RestPullRequestPage[] {
    const value = parseJson(raw, label);
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} returned an invalid pull-request page list`);
    }
    const pages: unknown[] = value;
    const pullRequests: RestPullRequestPage[] = [];
    for (const page of pages) {
        if (!Array.isArray(page)) {
            throw new TypeError(`${label} returned an invalid pull-request page list`);
        }
        const entries: unknown[] = page;
        for (const entry of entries) {
            if (!isRestPullRequestPage(entry)) {
                throw new Error(`${label} returned an invalid pull-request page`);
            }
            pullRequests.push(entry);
        }
    }
    return pullRequests;
}

function restPullRequest(pullRequest: RestPullRequestPage): PullRequest {
    return {
        number: pullRequest.number,
        state: restPullRequestState(pullRequest.state, pullRequest.merged_at),
        isDraft: pullRequest.draft,
        headRefName: pullRequest.head.ref,
        headRefOid: pullRequest.head.sha,
        headRepository: pullRequest.head.repo?.full_name ?? null,
        baseRefName: pullRequest.base?.ref ?? null,
        mergedAt: mergedTimestamp(pullRequest.merged_at),
    };
}

function repositoryReader(shell: ShellRunner): () => string {
    let cachedRepository: string | undefined;
    // gh answers the checkout query from git config any lane can write, where
    // `remote.<name>.gh-resolved` overrides the remote URL, so the answer is asserted before any
    // ownership read uses it.
    return () => {
        if (cachedRepository === undefined) {
            const nameWithOwner = shell.capture('gh', [
                'repo',
                'view',
                '--json',
                'nameWithOwner',
                '--jq',
                '.nameWithOwner',
            ]);
            assertRequiredRepository(nameWithOwner);
            cachedRepository = nameWithOwner;
        }
        return cachedRepository;
    };
}

function pullRequestQueries(shell: ShellRunner, repository: () => string) {
    const gh = (args: string[]) => shell.capture('gh', args);
    return {
        pullRequests: (branch: string) => {
            const nameWithOwner = repository();
            const [owner] = nameWithOwner.split('/');
            if (owner === undefined || owner === '') {
                fail('cannot identify the repository owner');
            }
            const pages = restPullRequestPages(
                shell.capture('gh', [
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/${nameWithOwner}/pulls?state=all&head=${owner}%3A${encodeURIComponent(branch)}&per_page=100`,
                ]),
                'pull-request query'
            );
            return pages.map(restPullRequest);
        },
        commitPullRequests: (sha: string) => {
            const nameWithOwner = repository();
            try {
                const pages = restPullRequestPages(
                    shell.capture('gh', [
                        'api',
                        '--paginate',
                        '--slurp',
                        `repos/${nameWithOwner}/commits/${sha}/pulls?per_page=100`,
                    ]),
                    'commit pull-request query'
                );
                return pages.map(restPullRequest);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (message.includes('No commit found for SHA') || message.includes('422') || message.includes('404')) {
                    return [];
                }
                throw error;
            }
        },
        comments: (number: number) => readPullRequestComments(gh, repository(), number),
        stateEvents: (number: number) => readPullRequestStateEvents(gh, repository(), number),
        replacement: (number: number) => readReplacementPullRequest(gh, repository(), number),
    };
}

function worktreeReaders(shell: ShellRunner, primaryRoot: string) {
    const assertValidWorktreeCheckout = (path: string, allowStandaloneGitDir = false) => {
        const violation = worktreeCheckoutViolation(path, shell, primaryRoot, allowStandaloneGitDir);
        if (violation !== undefined) {
            refuse(violation);
        }
    };
    return {
        worktrees: () => parseWorktrees(shell.capture('git', ['worktree', 'list', '--porcelain', '-z'])),
        active: (path: string) => laneIsActive(path, shell),
        processAlive: (pid: number) => {
            try {
                process.kill(pid, 0);
                return true;
            } catch (error) {
                return error instanceof Error && 'code' in error && error.code !== 'ESRCH';
            }
        },
        dirty: (path: string, head: string) => {
            if (folderIsAbsent(path)) {
                return absentLaneIndexIsDirty(path, head, shell, primaryRoot);
            }
            assertValidWorktreeCheckout(path, false);
            return shell.capture('git', ['-C', path, 'status', '--porcelain=v1', '--untracked-files=all']) !== '';
        },
        ignored: (path: string) => {
            if (folderIsAbsent(path)) {
                return [];
            }
            assertValidWorktreeCheckout(path, true);
            return listIgnored(path, shell);
        },
        operation: (path: string) => {
            if (!folderIsAbsent(path)) {
                assertValidWorktreeCheckout(path, false);
            }
            return runningOperation(path, shell, primaryRoot);
        },
        administrationDirectory: (path: string) => administrationDirectory(path, shell, primaryRoot),
        remoteHead: (branch: string) => {
            const head = shell.capture('git', [
                'for-each-ref',
                '--format=%(objectname)',
                `refs/remotes/origin/${branch}`,
            ]);
            return head === '' ? undefined : head;
        },
    };
}

function receiptReaders(shell: ShellRunner, primaryRoot: string) {
    return {
        readReceipt: (laneName: string) => {
            const path = join(primaryRoot, STRAND_RECEIPTS_DIR, `${laneName}.json`);
            return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
        },
        writeReceipt: (laneName: string, body: string) => {
            const directory = join(primaryRoot, STRAND_RECEIPTS_DIR);
            mkdirSync(directory, { recursive: true });
            writeFileSync(join(directory, `${laneName}.json`), body);
        },
        readRef: (ref: string) => {
            const heads = shell.capture('git', ['for-each-ref', '--format=%(objectname)', ref]);
            if (heads.includes('\n')) {
                fail(`strand ref ${ref} does not name one ref`);
            }
            return heads === '' ? undefined : heads;
        },
        // An empty old value makes the update create-only: it fails if the ref appeared meanwhile.
        createRef: (ref: string, head: string) => shell.run('git', ['update-ref', ref, head, '']),
        deleteBranch: (branch: string) => shell.run('git', ['branch', '-D', branch]),
        clearGuardFailure: (laneName: string) => clearGuardFailureReceipt(primaryRoot, laneName),
        ownership: shellFailedRemovalOwnershipPort(shell, primaryRoot),
        log: (message: string) => {
            console.log(message);
        },
    };
}

export function shellPort(shell: ShellRunner = { capture, run }, root?: string): LaneStrandPort {
    const repository = repositoryReader(shell);
    const primaryRoot = root ?? resolvePrimaryRoot();
    return {
        fetch: () => fetchOrAcceptCompletedFetch(shell),
        repository,
        currentDirectory: () => realpathSync(process.cwd()),
        ...worktreeReaders(shell, primaryRoot),
        ...pullRequestQueries(shell, repository),
        lock: (path, reason = `lane-remove:${process.pid}`) =>
            shell.run('git', ['worktree', 'lock', '--reason', reason, path]),
        unlock: (path) => shell.run('git', ['worktree', 'unlock', path]),
        remove: (path) => shell.run('git', ['worktree', 'remove', path]),
        ...receiptReaders(shell, primaryRoot),
    };
}
