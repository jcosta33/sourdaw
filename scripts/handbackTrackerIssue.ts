import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fsyncSync,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isValidClaimToken, releasedClaimBody, trustedClaimRuntime, type Gh } from './claimTrackerIssue.ts';
import {
    REQUIRED_REPOSITORY,
    authenticateOrchestratorSession,
    assertTrustedExecutingBlob,
    githubAuthorizationGitEnv,
    originMainBlob,
    parseJson,
    spawnCapture,
} from './githubAppIdentity.ts';
import { assertNoHandbackSuccessor, verifyHandbackDelivery } from './handbackTrackerAdmission.ts';
import { readHandbackState } from './handbackTrackerState.ts';
import { WORKFLOW_STATUS_DEFINITIONS, setIssueStatus } from './issueStatus.ts';
import { fail } from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';
import { patchClaimCommentArgs } from './releaseTrackerIssue.ts';
import {
    executeIssueHandback,
    type HandbackCompletion,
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

const PLAIN_LABEL_LIST_LIMIT = 200;

/** Resolve the live repository label names, refusing a malformed or possibly truncated read. */
export function readRepositoryLabelNames(gh: Gh): Set<string> {
    const rows = parseJson<unknown>(
        gh([
            'label',
            'list',
            '--repo',
            REQUIRED_REPOSITORY,
            '--limit',
            String(PLAIN_LABEL_LIST_LIMIT),
            '--json',
            'name',
        ]),
        'repository label list'
    );
    if (!Array.isArray(rows)) {
        return fail('repository label list returned malformed data');
    }
    if (rows.length >= PLAIN_LABEL_LIST_LIMIT) {
        return fail(
            `repository label list reached its ${PLAIN_LABEL_LIST_LIMIT}-label limit; refusing a possibly truncated label set`
        );
    }
    const names = new Set<string>();
    for (const row of rows) {
        if (typeof row !== 'object' || row === null || Array.isArray(row)) {
            return fail('repository label list returned malformed data');
        }
        const name = (row as { name?: unknown }).name;
        if (typeof name !== 'string' || name.length === 0) {
            return fail('repository label list returned malformed data');
        }
        names.add(name);
    }
    return names;
}

const JOURNAL_DISPOSITIONS = ['ready', 'tracking', 'needs-evidence'];
const WORKFLOW_STATUS_NAMES = WORKFLOW_STATUS_DEFINITIONS.map((definition) => definition.name);
const journalObject = (input: unknown): Record<string, unknown> => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return fail('handback journal malformed');
    }
    return input as Record<string, unknown>;
};
const nonempty = (input: unknown): input is string => typeof input === 'string' && input.length > 0;
const positiveInteger = (input: unknown): input is number =>
    typeof input === 'number' && Number.isSafeInteger(input) && input > 0;

function validateJournalRequest(value: unknown, message: string): void {
    const request = journalObject(value);
    if (
        !positiveInteger(request.issue) ||
        !positiveInteger(request.pullRequest) ||
        typeof request.claim !== 'string' ||
        !isValidClaimToken(request.claim) ||
        !JOURNAL_DISPOSITIONS.includes(String(request.disposition))
    ) {
        fail(message);
    }
}

function validateJournal(value: unknown): HandbackIntent {
    const intent = journalObject(value);
    validateJournalRequest(intent.request, 'handback journal malformed');
    const proof = journalObject(intent.proof);
    if (
        !positiveInteger(intent.claimId) ||
        !nonempty(proof.receiptId) ||
        !nonempty(proof.head) ||
        !nonempty(proof.branch)
    ) {
        return fail('handback journal malformed');
    }
    validateJournalState(intent.initialState);
    return value as HandbackIntent;
}

function validateCompletion(value: unknown): HandbackCompletion {
    const completion = journalObject(value);
    validateJournalRequest(completion.request, 'handback completion marker malformed');
    const proof = journalObject(completion.proof);
    if (
        !positiveInteger(completion.claimId) ||
        !nonempty(proof.receiptId) ||
        !nonempty(proof.head) ||
        !nonempty(proof.branch)
    ) {
        return fail('handback completion marker malformed');
    }
    return value as HandbackCompletion;
}

function validateJournalState(value: unknown): void {
    const state = journalObject(value);
    if (typeof state.open !== 'boolean') {
        fail('handback journal malformed');
    }
    validateJournalNative(state.native);
    if (!Array.isArray(state.claims)) {
        fail('handback journal malformed');
    }
    for (const claim of state.claims) {
        validateJournalClaim(claim);
    }
}

function validateJournalNative(value: unknown): void {
    const native = journalObject(value);
    if (!nonempty(native.issueId) || (native.state !== 'OPEN' && native.state !== 'CLOSED')) {
        fail('handback journal native state malformed');
    }
    if (!Array.isArray(native.labels) || !native.labels.every(nonempty)) {
        fail('handback journal native state malformed');
    }
    validateJournalStatus(native.status);
    const workflowStatusIds = journalObject(native.workflowStatusIds);
    for (const name of WORKFLOW_STATUS_NAMES) {
        if (!nonempty(workflowStatusIds[name])) {
            fail('handback journal native state malformed');
        }
    }
}

function validateJournalStatus(value: unknown): void {
    const status = journalObject(value);
    if (status.kind === 'workflow') {
        const id = status.id;
        const name = status.name;
        if (
            !nonempty(id) ||
            typeof name !== 'string' ||
            !WORKFLOW_STATUS_NAMES.some((candidate) => candidate === name)
        ) {
            fail('handback journal native status malformed');
        }
        return;
    }
    if (status.kind === 'unset') {
        return;
    }
    if (status.kind === 'unrecognized') {
        if (!nonempty(status.name) || !nonempty(status.id)) {
            fail('handback journal native status malformed');
        }
        return;
    }
    fail('handback journal native status malformed');
}

function validateJournalClaim(value: unknown): void {
    const claim = journalObject(value);
    if (
        !positiveInteger(claim.commentId) ||
        !nonempty(claim.token) ||
        (claim.version !== 'v1' && claim.version !== 'v2') ||
        typeof claim.released !== 'boolean' ||
        !nonempty(claim.createdAt) ||
        !Number.isFinite(Date.parse(claim.createdAt))
    ) {
        fail('handback journal claim malformed');
    }
}

export type HandbackJournal = {
    read(): HandbackIntent | null;
    write(intent: HandbackIntent): void;
    readCompletion(): HandbackCompletion | null;
    writeCompletion(completion: HandbackCompletion): void;
};

function readJournalFile<Value>(path: string, label: string, validate: (value: unknown) => Value): Value | null {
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
            return fail(`${label} is not a regular file`);
        }
        return validate(parseJsonWithoutDuplicateMembers(readFileSync(fd, 'utf8')));
    } finally {
        closeSync(fd);
    }
}

function writeJournalFile(path: string, value: unknown): void {
    const temporary = `${path}.${randomUUID()}.tmp`;
    const fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
    );
    try {
        try {
            writeFileSync(fd, JSON.stringify(value));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        linkSync(temporary, path);
    } finally {
        unlinkSync(temporary);
    }
    const directory = openSync(dirname(path), constants.O_RDONLY);
    try {
        fsyncSync(directory);
    } finally {
        closeSync(directory);
    }
}

export function openHandbackJournal(primaryRoot: string, request: HandbackRequest): HandbackJournal {
    const directory = join(primaryRoot, '.git', 'sourdaw-handback-intents');
    mkdirSync(directory, { mode: 0o700, recursive: true });
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
        return fail('handback journal directory is invalid');
    }
    const intentPath = join(directory, `${request.issue}-${request.claim}.json`);
    const completionPath = join(directory, `${request.issue}-${request.claim}.complete.json`);
    return {
        read: () => readJournalFile(intentPath, 'handback journal', validateJournal),
        write: (intent) => writeJournalFile(intentPath, intent),
        readCompletion: () => readJournalFile(completionPath, 'handback completion marker', validateCompletion),
        writeCompletion: (completion) => writeJournalFile(completionPath, completion),
    };
}

export type HandbackCliDependencies = {
    bind: () => void;
    authenticate: () => { env: NodeJS.ProcessEnv; dispose: () => void };
    port: (request: HandbackRequest, session: { env: NodeJS.ProcessEnv }) => HandbackPort;
};

function realDependencies(): HandbackCliDependencies {
    const runtime = trustedClaimRuntime(process.env, 'issue:handback');
    return {
        bind: () => {
            if (realpathSync(process.cwd()) !== realpathSync(runtime.primaryRoot)) {
                fail('handback must run in protected primary');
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
            const journal = openHandbackJournal(runtime.primaryRoot, request);
            return {
                withLease: (callback) => withRepositoryTrackerMutationLease(runtime.primaryRoot, callback),
                readState: () => readHandbackState(request, gh),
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
                readIntent: () => journal.read(),
                writeIntent: (value) => journal.write(value),
                readCompletion: () => journal.readCompletion(),
                writeCompletion: (value) => journal.writeCompletion(value),
                plainLabelExists: (label) => readRepositoryLabelNames(gh).has(label),
                releaseClaim: (claim) => {
                    gh(
                        patchClaimCommentArgs(
                            claim.commentId,
                            releasedClaimBody({ token: claim.token, version: claim.version })
                        )
                    );
                },
                setNativeStatus: (state, destination) => {
                    setIssueStatus(gh, state, destination);
                },
                addPlainLabel: (label) => {
                    gh(['issue', 'edit', String(request.issue), '--repo', REQUIRED_REPOSITORY, '--add-label', label]);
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
