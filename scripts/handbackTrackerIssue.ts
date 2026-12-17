import {
    closeSync,
    constants,
    fsyncSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { issueEditLabelsArgs, trustedClaimRuntime } from './claimTrackerIssue.ts';
import {
    authenticateOrchestratorSession,
    assertTrustedExecutingBlob,
    githubAuthorizationGitEnv,
    ORCHESTRATOR_USER_NODE_ID,
    originMainBlob,
    spawnCapture,
} from './githubAppIdentity.ts';
import { assertNoHandbackSuccessor, verifyHandbackDelivery } from './handbackTrackerAdmission.ts';
import { readHandbackState, type HandbackBoardOption } from './handbackTrackerState.ts';
import { fail } from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';
import {
    executeIssueHandback,
    type HandbackIntent,
    type HandbackPort,
    type HandbackRequest,
} from './trackerIssueHandback.ts';
import { parseJsonWithoutDuplicateMembers } from './uniqueKeyJson.ts';

const USAGE = 'usage: pnpm issue:handback <issue> --pr <pr> --claim <UUID> --status <ready|tracking|needs-evidence>';
export function parseHandbackArgs(args: string[]): HandbackRequest {
    if (args.length !== 7 || args[1] !== '--pr' || args[3] !== '--claim' || args[5] !== '--status') {
        return fail(USAGE);
    }
    const issue = Number(args[0]);
    const pullRequest = Number(args[2]);
    const claim = args[4];
    const disposition = args[6];
    if (
        !Number.isSafeInteger(issue) ||
        issue <= 0 ||
        !Number.isSafeInteger(pullRequest) ||
        pullRequest <= 0 ||
        !claim ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(claim) ||
        (disposition !== 'ready' && disposition !== 'tracking' && disposition !== 'needs-evidence')
    ) {
        return fail(USAGE);
    }
    return { issue, pullRequest, claim, disposition };
}

const journalObject = (input: unknown): Record<string, unknown> => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return fail('handback journal malformed');
    }
    return input as Record<string, unknown>;
};
const nonempty = (input: unknown): input is string => typeof input === 'string' && input.length > 0;

function validateJournal(value: unknown): HandbackIntent {
    const intent = journalObject(value);
    const request = journalObject(intent.request);
    const state = journalObject(intent.initialState);
    const proof = journalObject(intent.proof);
    if (
        !Number.isSafeInteger(request.issue) ||
        !Number.isSafeInteger(request.pullRequest) ||
        !nonempty(request.claim) ||
        !['ready', 'tracking', 'needs-evidence'].includes(String(request.disposition)) ||
        !nonempty(intent.claimId) ||
        !nonempty(proof.receiptId) ||
        !nonempty(proof.head) ||
        !nonempty(proof.branch) ||
        typeof state.open !== 'boolean' ||
        !Array.isArray(state.statusLabels) ||
        !state.statusLabels.every(nonempty) ||
        !Array.isArray(state.events) ||
        !Array.isArray(state.boards)
    ) {
        return fail('handback journal malformed');
    }
    validateJournalEvents(state.events);
    validateJournalBoards(state.boards);
    return value as HandbackIntent;
}

function validateJournalEvents(events: unknown[]): void {
    for (const value of events) {
        const event = journalObject(value);
        if (!nonempty(event.id)) {
            return fail('handback journal event malformed');
        }
        if (event.kind === 'claim') {
            if (!nonempty(event.token) || !nonempty(event.createdAt)) {
                return fail('handback journal claim malformed');
            }
        } else if (event.kind === 'labeled' || event.kind === 'unlabeled') {
            if (!nonempty(event.actor) || !nonempty(event.label)) {
                return fail('handback journal label malformed');
            }
        } else if (event.kind === 'closed' || event.kind === 'reopened') {
            if (!nonempty(event.actor)) {
                return fail('handback journal lifecycle malformed');
            }
        } else {
            return fail('handback journal event malformed');
        }
    }
}

function validateJournalBoards(boards: unknown[]): void {
    for (const value of boards) {
        const board = journalObject(value);
        if (
            !nonempty(board.itemId) ||
            !nonempty(board.projectId) ||
            typeof board.archived !== 'boolean' ||
            !nonempty(board.status)
        ) {
            return fail('handback journal board malformed');
        }
    }
}

function journal(primaryRoot: string, request: HandbackRequest) {
    const directory = join(primaryRoot, '.git', 'sourdaw-handback-intents');
    mkdirSync(directory, { mode: 0o700, recursive: true });
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
        return fail('handback journal directory is invalid');
    }
    const path = join(directory, `${request.issue}-${request.claim}.json`);
    return {
        read(): HandbackIntent | null {
            let fd: number;
            try {
                fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                    return null;
                }
                throw error;
            }
            try {
                if (!fstatSync(fd).isFile()) {
                    return fail('handback journal is not a regular file');
                }
                const parsed = parseJsonWithoutDuplicateMembers(readFileSync(fd, 'utf8'));
                return validateJournal(parsed);
            } finally {
                closeSync(fd);
            }
        },
        write(intent: HandbackIntent): void {
            const fd = openSync(
                path,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                0o600
            );
            try {
                writeFileSync(fd, JSON.stringify(intent));
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            const dir = openSync(directory, constants.O_RDONLY);
            try {
                fsyncSync(dir);
            } finally {
                closeSync(dir);
            }
        },
    };
}

export type HandbackCliDependencies = {
    bind: () => void;
    authenticate: () => { env: NodeJS.ProcessEnv; dispose: () => void };
    port: (request: HandbackRequest, session: { env: NodeJS.ProcessEnv }) => HandbackPort;
};

function realDependencies(): HandbackCliDependencies {
    const runtime = trustedClaimRuntime();
    return {
        bind: () => {
            if (realpathSync(process.cwd()) !== realpathSync(runtime.primaryRoot)) {
                return fail('handback must run in protected primary');
            }
            const file = fileURLToPath(import.meta.url);
            assertTrustedExecutingBlob(
                'scripts/handbackTrackerIssue.ts',
                file,
                originMainBlob(
                    'scripts/handbackTrackerIssue.ts',
                    runtime.primaryRoot,
                    githubAuthorizationGitEnv(),
                    runtime.gitPath,
                    runtime.originCommit
                ),
                readFileSync(file, 'utf8')
            );
        },
        authenticate: () => authenticateOrchestratorSession().session,
        port: (request, session) => {
            const gh = (ghArgs: string[]) =>
                spawnCapture(runtime.ghPath, ghArgs, { cwd: runtime.primaryRoot, env: session.env });
            const intent = journal(runtime.primaryRoot, request);
            let boardOptions: HandbackBoardOption[] = [];
            return {
                writerActor: ORCHESTRATOR_USER_NODE_ID,
                withLease: (callback) => withRepositoryTrackerMutationLease(runtime.primaryRoot, callback),
                readState: () =>
                    readHandbackState(request, gh, (options) => {
                        boardOptions = options;
                    }),
                verifyDelivery: (claim) => verifyHandbackDelivery(request, claim, gh),
                assertNoSuccessor: (proof) =>
                    assertNoHandbackSuccessor(
                        request,
                        proof,
                        gh,
                        () =>
                            spawnCapture(runtime.gitPath, ['worktree', 'list', '--porcelain', '-z'], {
                                cwd: runtime.primaryRoot,
                                env: githubAuthorizationGitEnv(),
                                trim: false,
                            }),
                        () =>
                            spawnCapture(
                                runtime.gitPath,
                                ['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/heads'],
                                {
                                    cwd: runtime.primaryRoot,
                                    env: githubAuthorizationGitEnv(),
                                    trim: false,
                                }
                            )
                    ),
                readIntent: () => intent.read(),
                writeIntent: (value) => intent.write(value),
                swapStatusLabels: (destination) => {
                    gh(issueEditLabelsArgs(request.issue, { add: destination, remove: ['status:active'] }));
                },
                moveBoardStatus: (board, destination) => {
                    const matches = boardOptions.filter(
                        (option) =>
                            option.projectId === board.projectId &&
                            option.itemId === board.itemId &&
                            option.destination === destination
                    );
                    const option = matches[0];
                    if (matches.length !== 1 || !option) {
                        return fail('handback board preflight missing');
                    }
                    gh([
                        'project',
                        'item-edit',
                        '--project-id',
                        board.projectId,
                        '--id',
                        board.itemId,
                        '--field-id',
                        option.fieldId,
                        '--single-select-option-id',
                        option.optionId,
                    ]);
                },
                log: (message) => console.log(message),
            };
        },
    };
}

export function runHandbackTrackerIssueCli(args: string[], dependencies?: HandbackCliDependencies): Promise<number> {
    return new Promise((resolve) => {
        resolve(handbackTrackerIssueFromCli(args, dependencies));
    });
}

function handbackTrackerIssueFromCli(args: string[], dependencies?: HandbackCliDependencies): number {
    if (args.length === 1 && args[0] === '--help') {
        console.log(USAGE);
        return 0;
    }
    const request = parseHandbackArgs(args);
    const wired = dependencies ?? realDependencies();
    wired.bind();
    const session = wired.authenticate();
    try {
        executeIssueHandback(request, wired.port(request, session));
        return 0;
    } finally {
        session.dispose();
    }
}
