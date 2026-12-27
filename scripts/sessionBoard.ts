#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    assertTrustedExecutingBlob,
    authenticateOrchestratorSession,
    githubAuthorizationGitEnv,
    originMainBlob,
    spawnCapture,
} from './githubAppIdentity.ts';
import {
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    fail,
} from './prContract.ts';
import {
    SESSION_BOARD_REPOSITORY,
    addDraft,
    addItem,
    closeProject,
    copyProject,
    isSessionBoard,
    linkRepository,
    readLivePlanningStatusNames,
    readOwnerProjects,
    readProjectRepositories,
    readProjectStatusOptions,
    readProjectWorkflows,
    readRepositoryId,
    requireIssue,
    requireOpenSessionBoard,
    requirePullRequestNodeId,
    requireSessionBoard,
    resolveTemplateProject,
    setSessionBoardMarker,
    type Gh,
    type SessionBoardWorkflow,
} from './sessionBoardGithub.ts';

export {
    SESSION_BOARD_MARKER,
    SESSION_BOARD_MARKER_PREFIX,
    SESSION_BOARD_OWNER,
    SESSION_BOARD_REPOSITORY,
    SESSION_BOARD_TEMPLATE_TITLE,
    isSessionBoard,
} from './sessionBoardGithub.ts';
export type { Gh } from './sessionBoardGithub.ts';

export const SESSION_BOARD_USAGE = [
    'usage: pnpm session-board <command> ...',
    '  open <title> [--issue <number>]... [--draft <title>]...',
    '  add-issues <board> <number>...',
    '  add-draft <board> <title> [--body <text>]',
    '  add-pr <board> <number>...',
    '  list',
    '  retire <board>',
].join('\n');

const MAX_TITLE_LENGTH = 100;

function hasControlCharacter(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
            return true;
        }
    }
    return false;
}

function normalizeTitle(value: string, label: string): string {
    const title = value.trim();
    if (title.length === 0) {
        fail(`${label} must not be empty`);
    }
    if (title.length > MAX_TITLE_LENGTH) {
        fail(`${label} must be at most ${MAX_TITLE_LENGTH} characters`);
    }
    if (hasControlCharacter(title)) {
        fail(`${label} must not contain control characters or newlines`);
    }
    return title;
}

function positiveInteger(value: string, label: string): number {
    if (!/^[1-9][0-9]*$/u.test(value)) {
        fail(`${label} must be a positive integer`);
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number)) {
        fail(`${label} must be a safe positive integer`);
    }
    return number;
}

export function parseBoardReference(value: string): number {
    const urlMatch = /^https:\/\/github\.com\/users\/jcosta33\/projects\/([1-9][0-9]*)\/?$/u.exec(value);
    if (urlMatch !== null) {
        return positiveInteger(urlMatch[1] ?? '', 'session board number');
    }
    if (/^[1-9][0-9]*$/u.test(value)) {
        return positiveInteger(value, 'session board number');
    }
    return fail(
        `invalid session board reference "${value}"; expected a project number or ` +
            'https://github.com/users/jcosta33/projects/<number>'
    );
}

export type OpenSessionBoardArgs = { command: 'open'; title: string; issues: number[]; drafts: string[] };
export type AddIssuesArgs = { command: 'add-issues'; board: number; issues: number[] };
export type AddDraftArgs = { command: 'add-draft'; board: number; title: string; body: string };
export type AddPullRequestsArgs = { command: 'add-pr'; board: number; pullRequests: number[] };
export type ListSessionBoardsArgs = { command: 'list' };
export type RetireSessionBoardArgs = { command: 'retire'; board: number };
export type SessionBoardArgs =
    | { command: 'help' }
    | OpenSessionBoardArgs
    | AddIssuesArgs
    | AddDraftArgs
    | AddPullRequestsArgs
    | ListSessionBoardsArgs
    | RetireSessionBoardArgs;

function duplicateValue<Value>(values: readonly Value[]): Value | undefined {
    return values.find((value, index) => values.indexOf(value) !== index);
}

function parseOpenArgs(rest: readonly string[]): OpenSessionBoardArgs {
    const [rawTitle, ...options] = rest;
    if (rawTitle === undefined) {
        fail(SESSION_BOARD_USAGE);
    }
    const title = normalizeTitle(rawTitle, 'session board title');
    const issues: number[] = [];
    const drafts: string[] = [];
    for (let index = 0; index < options.length; index += 2) {
        const flag = options[index];
        const value = options[index + 1];
        if (value === undefined) {
            fail(SESSION_BOARD_USAGE);
        }
        if (flag === '--issue') {
            issues.push(positiveInteger(value, 'issue number'));
        } else if (flag === '--draft') {
            drafts.push(normalizeTitle(value, 'draft title'));
        } else {
            fail(SESSION_BOARD_USAGE);
        }
    }
    const repeatedIssue = duplicateValue(issues);
    if (repeatedIssue !== undefined) {
        fail(`issue #${repeatedIssue} is listed more than once`);
    }
    const repeatedDraft = duplicateValue(drafts);
    if (repeatedDraft !== undefined) {
        fail(`draft title "${repeatedDraft}" is listed more than once`);
    }
    return { command: 'open', title, issues, drafts };
}

function parseBoardAndNumbers(rest: readonly string[], label: string): { board: number; numbers: number[] } {
    const [rawBoard, ...rawNumbers] = rest;
    if (rawBoard === undefined || rawNumbers.length === 0) {
        fail(SESSION_BOARD_USAGE);
    }
    const board = parseBoardReference(rawBoard);
    const numbers = rawNumbers.map((raw) => positiveInteger(raw, label));
    const repeated = duplicateValue(numbers);
    if (repeated !== undefined) {
        fail(`${label} ${repeated} is listed more than once`);
    }
    return { board, numbers };
}

export function parseSessionBoardArgs(args: readonly string[]): SessionBoardArgs {
    if (args[0] === '--help' || args[1] === '--help') {
        return { command: 'help' };
    }
    try {
        return parseSessionBoardCommand(args);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('usage: pnpm session-board')) {
            throw error;
        }
        return fail(`${message}\n${SESSION_BOARD_USAGE}`);
    }
}

function parseSessionBoardCommand(args: readonly string[]): SessionBoardArgs {
    const [command, ...rest] = args;
    if (command === undefined) {
        return fail(SESSION_BOARD_USAGE);
    }
    switch (command) {
        case 'open':
            return parseOpenArgs(rest);
        case 'add-issues': {
            const { board, numbers } = parseBoardAndNumbers(rest, 'issue number');
            return { command: 'add-issues', board, issues: numbers };
        }
        case 'add-pr': {
            const { board, numbers } = parseBoardAndNumbers(rest, 'pull request number');
            return { command: 'add-pr', board, pullRequests: numbers };
        }
        case 'add-draft': {
            const [rawBoard, rawTitle, ...options] = rest;
            if (rawBoard === undefined || rawTitle === undefined) {
                fail(SESSION_BOARD_USAGE);
            }
            const board = parseBoardReference(rawBoard);
            const title = normalizeTitle(rawTitle, 'draft title');
            if (options.length === 0) {
                return { command: 'add-draft', board, title, body: '' };
            }
            if (options.length !== 2 || options[0] !== '--body' || options[1] === undefined) {
                fail(SESSION_BOARD_USAGE);
            }
            return { command: 'add-draft', board, title, body: options[1] };
        }
        case 'list':
            if (rest.length > 0) {
                fail(SESSION_BOARD_USAGE);
            }
            return { command: 'list' };
        case 'retire': {
            if (rest.length !== 1) {
                fail(SESSION_BOARD_USAGE);
            }
            return { command: 'retire', board: parseBoardReference(rest[0] ?? '') };
        }
        default:
            return fail(SESSION_BOARD_USAGE);
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function statusMatchKey(name: string): string {
    return name.trim().toLowerCase().replaceAll(/\s+/gu, ' ');
}

function assertStatusOptionCoverage(
    optionNames: readonly string[],
    liveStatusNames: readonly string[],
    boardLabel: string
): void {
    const optionKeys = new Set(optionNames.map(statusMatchKey));
    const missing = liveStatusNames.filter((name) => !optionKeys.has(statusMatchKey(name)));
    if (missing.length > 0) {
        fail(
            `${boardLabel} Status options are missing live issue statuses ` +
                `${missing.map((name) => `"${name}"`).join(', ')}; refusing: with issue-status sync on, the ` +
                'Item added to project workflow uses the matching option or the configured fallback, so an unmatched ' +
                'status can write an unintended native status when an issue is added'
        );
    }
}

function assertIssueStatusMatched(
    issue: { number: number; statusName: string | null },
    optionNames: readonly string[]
): void {
    const statusName = issue.statusName;
    if (statusName === null) {
        fail(
            `refusing to add issue #${issue.number}: its native status is unset. With issue-status sync on, the ` +
                'Item added to project workflow can set its native status from a board Status option or the ' +
                'configured fallback. Set a native status that matches a board Status option first'
        );
    }
    if (!optionNames.some((option) => statusMatchKey(option) === statusMatchKey(statusName))) {
        fail(
            `refusing to add issue #${issue.number}: native status "${statusName}" matches no board Status option. ` +
                'With issue-status sync on, the Item added to project workflow could write an unintended native ' +
                'status. Align the option or the issue status first'
        );
    }
}

export const AUTOMATIC_INTAKE_WORKFLOWS: readonly string[] = ['Auto-add sub-issues to project', 'Auto-add to project'];

function assertNoAutomaticIntakeWorkflows(workflows: readonly SessionBoardWorkflow[], boardLabel: string): void {
    const intake = workflows.find((workflow) => workflow.enabled && AUTOMATIC_INTAKE_WORKFLOWS.includes(workflow.name));
    if (intake !== undefined) {
        fail(
            `${boardLabel} has the enabled workflow "${intake.name}"; remove that workflow before adding issues: ` +
                'automatic intake can add items (for example unlisted sub-issues) outside the board membership'
        );
    }
}

export function openSessionBoard(
    input: { title: string; issues: number[]; drafts: string[] },
    gh: Gh,
    log: (message: string) => void
): void {
    const { ownerId, projects } = readOwnerProjects(gh);
    const loweredTitle = input.title.toLowerCase();
    const collision = projects.find((project) => project.title.toLowerCase() === loweredTitle);
    if (collision !== undefined) {
        fail(
            `a project titled "${collision.title}" already exists as #${collision.number}; ` +
                'choose another session board title'
        );
    }
    const template = resolveTemplateProject(projects);
    const linkedRepositories = readProjectRepositories(gh, template.number);
    if (!linkedRepositories.includes(SESSION_BOARD_REPOSITORY)) {
        fail(
            `template project #${template.number} is not linked to ${SESSION_BOARD_REPOSITORY}; ` +
                'refusing to copy an unlinked template'
        );
    }
    assertNoAutomaticIntakeWorkflows(readProjectWorkflows(gh, template.number), `template project #${template.number}`);
    const liveStatusNames = readLivePlanningStatusNames(gh);
    const templateStatusOptions = readProjectStatusOptions(gh, template.number);
    assertStatusOptionCoverage(templateStatusOptions, liveStatusNames, `template project #${template.number}`);
    const issueContents = input.issues.map((number) => ({ number, ...requireIssue(gh, number) }));
    for (const issue of issueContents) {
        assertIssueStatusMatched(issue, templateStatusOptions);
    }
    const repositoryId = readRepositoryId(gh);

    const created = copyProject(gh, template.id, ownerId, input.title);
    const completed: string[] = [];
    try {
        setSessionBoardMarker(gh, created.id);
        completed.push('session board marker set');
        linkRepository(gh, created.id, repositoryId);
        completed.push(`${SESSION_BOARD_REPOSITORY} linked`);
        for (const draft of input.drafts) {
            addDraft(gh, created.id, draft, '');
            completed.push(`draft "${draft}" added`);
        }
        for (const issue of issueContents) {
            addItem(gh, created.id, issue.id, `issue #${issue.number}`);
            completed.push(`issue #${issue.number} added`);
        }
    } catch (error) {
        const added = completed.length === 0 ? 'no further setup step completed' : completed.join(', ');
        fail(
            `session board #${created.number} (${created.url}) was created, but a later setup step failed: ` +
                `${added}. The board was not rolled back. If its description marker is set, resume with ` +
                `pnpm session-board add-issues ${created.number} <number>... or ` +
                `pnpm session-board add-draft ${created.number} "<title>". Cause: ${errorMessage(error)}`
        );
    }
    log(`created session board #${created.number}: ${created.url}`);
}

export function addSessionBoardIssues(
    boardNumber: number,
    issueNumbers: readonly number[],
    gh: Gh,
    log: (message: string) => void
): void {
    const board = requireOpenSessionBoard(gh, boardNumber);
    assertNoAutomaticIntakeWorkflows(readProjectWorkflows(gh, board.number), `session board #${board.number}`);
    const liveStatusNames = readLivePlanningStatusNames(gh);
    const boardStatusOptions = readProjectStatusOptions(gh, board.number);
    assertStatusOptionCoverage(boardStatusOptions, liveStatusNames, `session board #${board.number}`);
    const contents = issueNumbers.map((number) => ({ number, ...requireIssue(gh, number) }));
    for (const issue of contents) {
        assertIssueStatusMatched(issue, boardStatusOptions);
    }
    for (const issue of contents) {
        addItem(gh, board.id, issue.id, `issue #${issue.number}`);
    }
    log(
        `session board #${board.number}: added issues ${issueNumbers.map((number) => `#${number}`).join(', ')}; ${board.url}`
    );
}

export function addSessionBoardDraft(
    boardNumber: number,
    title: string,
    body: string,
    gh: Gh,
    log: (message: string) => void
): void {
    const board = requireOpenSessionBoard(gh, boardNumber);
    addDraft(gh, board.id, title, body);
    log(`session board #${board.number}: added draft "${title}"; ${board.url}`);
}

export function addSessionBoardPullRequests(
    boardNumber: number,
    pullRequestNumbers: readonly number[],
    gh: Gh,
    log: (message: string) => void
): void {
    const board = requireOpenSessionBoard(gh, boardNumber);
    const contents = pullRequestNumbers.map((number) => ({
        number,
        id: requirePullRequestNodeId(gh, number),
    }));
    for (const pullRequest of contents) {
        addItem(gh, board.id, pullRequest.id, `pull request #${pullRequest.number}`);
    }
    log(
        `session board #${board.number}: added pull requests ${pullRequestNumbers.map((number) => `#${number}`).join(', ')}; ${board.url}`
    );
}

export function retireSessionBoard(boardNumber: number, gh: Gh, log: (message: string) => void): void {
    const board = requireSessionBoard(gh, boardNumber);
    if (board.closed) {
        log(`session board #${board.number} is already closed: ${board.url}`);
        return;
    }
    const label = `close session board #${board.number}`;
    closeProject(gh, board.id, label);
    log(`closed session board #${board.number}: ${board.url}`);
}

export function listSessionBoards(gh: Gh, log: (message: string) => void): void {
    const { projects } = readOwnerProjects(gh);
    for (const project of projects) {
        if (!isSessionBoard(project.shortDescription)) {
            continue;
        }
        log(`#${project.number} ${project.closed ? 'closed' : 'open'} ${project.title} ${project.url}`);
    }
}

function executeSessionBoardCommand(parsed: SessionBoardArgs, gh: Gh, log: (message: string) => void): void {
    switch (parsed.command) {
        case 'open':
            openSessionBoard(parsed, gh, log);
            return;
        case 'add-issues':
            addSessionBoardIssues(parsed.board, parsed.issues, gh, log);
            return;
        case 'add-draft':
            addSessionBoardDraft(parsed.board, parsed.title, parsed.body, gh, log);
            return;
        case 'add-pr':
            addSessionBoardPullRequests(parsed.board, parsed.pullRequests, gh, log);
            return;
        case 'list':
            listSessionBoards(gh, log);
            return;
        case 'retire':
            retireSessionBoard(parsed.board, gh, log);
            return;
        case 'help':
            return;
    }
}

export type TrustedSessionBoardRuntime = {
    primaryRoot: string;
    gitPath: string;
    ghPath: string;
    originCommit: string;
};

export function trustedSessionBoardRuntime(env: NodeJS.ProcessEnv = process.env): TrustedSessionBoardRuntime {
    const primaryRoot = env[TRUSTED_PRIMARY_ROOT_ENV];
    const gitPath = env[TRUSTED_GIT_PATH_ENV];
    const ghPath = env[TRUSTED_GH_PATH_ENV];
    const originCommit = env[TRUSTED_ORIGIN_COMMIT_ENV];
    if (
        primaryRoot === undefined ||
        gitPath === undefined ||
        ghPath === undefined ||
        originCommit === undefined ||
        !isAbsolute(primaryRoot) ||
        !isAbsolute(gitPath) ||
        !isAbsolute(ghPath) ||
        !/^[0-9a-f]{40,64}$/u.test(originCommit)
    ) {
        fail('session-board must run through the protected primary checkout launcher');
    }
    return { primaryRoot, gitPath, ghPath, originCommit };
}

/**
 * The runner-side half of the launcher trust boundary, matching issue:claim: the working directory
 * must be the protected primary root itself, and when origin/main carries this script the executing
 * source must equal that blob, so a mutated copy never reaches the operator credential.
 * assertTrustedExecutingBlob fails closed when origin/main does not carry the script.
 */
export function assertTrustedSessionBoardLauncherBinding(input: {
    resolvedCwd: string;
    resolvedPrimaryRoot: string;
    executingFile: string;
    executingSource: string;
    originSource: string | undefined;
}): void {
    if (input.resolvedCwd !== input.resolvedPrimaryRoot) {
        fail('session-board must be launched from the protected primary checkout');
    }
    assertTrustedExecutingBlob(
        'scripts/sessionBoard.ts',
        input.executingFile,
        input.originSource,
        input.executingSource
    );
}

export type SessionBoardAuthentication = { session: { env: NodeJS.ProcessEnv; dispose: () => void } };

export type SessionBoardCliDeps = {
    authenticate: () => SessionBoardAuthentication;
    bindLauncher: () => void;
    createGh: (session: SessionBoardAuthentication['session']) => Gh;
    log: (message: string) => void;
};

function realSessionBoardCliDeps(runtime: TrustedSessionBoardRuntime): SessionBoardCliDeps {
    const executingFile = fileURLToPath(import.meta.url);
    return {
        authenticate: () => authenticateOrchestratorSession(),
        bindLauncher: () =>
            assertTrustedSessionBoardLauncherBinding({
                resolvedCwd: realpathSync(process.cwd()),
                resolvedPrimaryRoot: realpathSync(runtime.primaryRoot),
                executingFile,
                executingSource: readFileSync(executingFile, 'utf8'),
                originSource: originMainBlob(
                    'scripts/sessionBoard.ts',
                    process.cwd(),
                    githubAuthorizationGitEnv(),
                    runtime.gitPath,
                    runtime.originCommit
                ),
            }),
        createGh: (session) => (ghArgs) => spawnCapture('gh', ghArgs, { cwd: runtime.primaryRoot, env: session.env }),
        log: (message) => console.log(message),
    };
}

export function runSessionBoardCli(args: string[], deps?: SessionBoardCliDeps): Promise<number> {
    // The executor runs synchronously, so a refusal still rejects rather than throws.
    return new Promise((resolve) => {
        resolve(sessionBoardFromCli(args, deps));
    });
}

function sessionBoardFromCli(args: string[], deps?: SessionBoardCliDeps): number {
    const parsed = parseSessionBoardArgs(args);
    if (parsed.command === 'help') {
        console.log(SESSION_BOARD_USAGE);
        return 0;
    }
    // Resolved after parsing so `--help` and syntax errors answer without the launcher environment.
    const wired = deps ?? realSessionBoardCliDeps(trustedSessionBoardRuntime());
    wired.bindLauncher();
    const auth = wired.authenticate();
    try {
        executeSessionBoardCommand(parsed, wired.createGh(auth.session), wired.log);
        return 0;
    } finally {
        auth.session.dispose();
    }
}
