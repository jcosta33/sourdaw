import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    SESSION_BOARD_MARKER,
    SESSION_BOARD_TEMPLATE_TITLE,
    assertTrustedSessionBoardLauncherBinding,
    isSessionBoard,
    parseBoardReference,
    parseSessionBoardArgs,
    runSessionBoardCli,
    trustedSessionBoardRuntime,
    type Gh,
    type SessionBoardCliDeps,
} from '../sessionBoard.ts';

const OWNER_ID = 'U_owner';
const REPOSITORY_ID = 'R_repo';
const REPOSITORY = 'jcosta33/sourdaw';
type FakeWorkflow = { name: string; enabled: boolean };
const DEFAULT_WORKFLOWS: readonly FakeWorkflow[] = [
    { name: 'Auto-close issue', enabled: true },
    { name: 'Item added to project', enabled: true },
    { name: 'Item closed', enabled: true },
    { name: 'Pull request linked to issue', enabled: true },
    { name: 'Pull request merged', enabled: true },
];
const DEFAULT_STATUS_OPTIONS = [
    'Draft',
    'Backlog',
    'Todo',
    'In progress',
    'In review',
    'Done',
    'Not planned',
    'Duplicate',
];
const DEFAULT_LIVE_STATUSES = [...DEFAULT_STATUS_OPTIONS];

type FakeIssue = { id: string; number: number; status?: string | null };
type FakePullRequest = { id: string; number: number };
type FakeItem = {
    id: string;
    kind: 'draft' | 'issue' | 'pr';
    contentId?: string;
    title?: string;
    body?: string;
    number?: number;
};
type FakeProject = {
    id: string;
    number: number;
    title: string;
    url: string;
    shortDescription: string | null;
    closed: boolean;
    repositories: string[];
    items: FakeItem[];
    statusOptions: string[] | null;
    workflows: FakeWorkflow[];
};

function projectUrl(number: number): string {
    return `https://github.com/users/jcosta33/projects/${number}`;
}

function templateProject(overrides: Partial<FakeProject> = {}): FakeProject {
    return {
        id: 'PVT_template',
        number: 42,
        title: SESSION_BOARD_TEMPLATE_TITLE,
        url: projectUrl(42),
        shortDescription: 'Template: a Sourdaw orchestrator session board. Use pnpm session-board open.',
        closed: false,
        repositories: [REPOSITORY],
        items: [],
        statusOptions: DEFAULT_STATUS_OPTIONS,
        workflows: DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })),
        ...overrides,
    };
}

function boardProject(number: number, overrides: Partial<FakeProject> = {}): FakeProject {
    return {
        id: `PVT_board_${number}`,
        number,
        title: `Session board ${number}`,
        url: projectUrl(number),
        shortDescription: SESSION_BOARD_MARKER,
        closed: false,
        repositories: [REPOSITORY],
        items: [],
        statusOptions: DEFAULT_STATUS_OPTIONS,
        workflows: DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })),
        ...overrides,
    };
}

type FakeOptions = {
    projects?: FakeProject[];
    issues?: FakeIssue[];
    pullRequests?: FakePullRequest[];
    pageSize?: number;
    planningStatusPageSize?: number;
    workflowPageSize?: number;
    liveStatuses?: string[] | null;
    failOn?: (input: { query: string; variables: Record<string, string> }) => string | undefined;
};

type CopyRequest = { templateId: string; ownerId: string; title: string; includeDraftIssues: string };

function fakeGithub(options: FakeOptions = {}) {
    const state = {
        projects: options.projects ?? [templateProject()],
        issues: (options.issues ?? []).map((issue): FakeIssue => ({ status: 'Todo', ...issue })),
        pullRequests: options.pullRequests ?? [],
        liveStatuses: options.liveStatuses === undefined ? DEFAULT_LIVE_STATUSES : options.liveStatuses,
        ownerId: OWNER_ID,
        repositoryId: REPOSITORY_ID,
        nextProjectNumber: 1 + Math.max(0, ...(options.projects ?? []).map((project) => project.number)),
        nextItemId: 1,
        copyRequests: [] as CopyRequest[],
    };
    const calls: string[][] = [];

    const projectFields = (project: FakeProject) => ({
        id: project.id,
        number: project.number,
        title: project.title,
        url: project.url,
        shortDescription: project.shortDescription,
        closed: project.closed,
    });

    const projectById = (id: string | undefined): FakeProject => {
        const project = state.projects.find((candidate) => candidate.id === id);
        if (project === undefined) {
            throw new Error(`unknown project id ${String(id)}`);
        }
        return project;
    };

    const mutate = (query: string, variables: Record<string, string>): unknown => {
        if (query.includes('copyProjectV2')) {
            state.copyRequests.push({
                templateId: variables.templateId ?? '',
                ownerId: variables.ownerId ?? '',
                title: variables.title ?? '',
                includeDraftIssues: variables.includeDraftIssues ?? '',
            });
            const number = state.nextProjectNumber;
            state.nextProjectNumber += 1;
            const template = projectById(variables.templateId);
            const project: FakeProject = {
                id: `PVT_new_${number}`,
                number,
                title: variables.title ?? '',
                url: projectUrl(number),
                shortDescription: null,
                closed: false,
                repositories: [],
                items: [],
                statusOptions: template.statusOptions === null ? null : [...template.statusOptions],
                workflows: template.workflows.map((workflow) => ({ ...workflow })),
            };
            state.projects.push(project);
            return {
                copyProjectV2: {
                    projectV2: { id: project.id, number, url: project.url, title: project.title },
                },
            };
        }
        if (query.includes('updateProjectV2') && query.includes('shortDescription')) {
            const project = projectById(variables.projectId);
            project.shortDescription = variables.shortDescription ?? null;
            return {
                updateProjectV2: {
                    projectV2: {
                        id: project.id,
                        number: project.number,
                        shortDescription: project.shortDescription,
                        url: project.url,
                    },
                },
            };
        }
        if (query.includes('updateProjectV2') && query.includes('closed:true')) {
            const project = projectById(variables.projectId);
            project.closed = true;
            return {
                updateProjectV2: {
                    projectV2: { id: project.id, number: project.number, closed: true, url: project.url },
                },
            };
        }
        if (query.includes('linkProjectV2ToRepository')) {
            const project = projectById(variables.projectId);
            if (variables.repositoryId !== state.repositoryId) {
                throw new Error(`unknown repository id ${String(variables.repositoryId)}`);
            }
            if (!project.repositories.includes(REPOSITORY)) {
                project.repositories.push(REPOSITORY);
            }
            return {
                linkProjectV2ToRepository: {
                    repository: { id: state.repositoryId, nameWithOwner: REPOSITORY },
                },
            };
        }
        if (query.includes('addProjectV2DraftIssue')) {
            const project = projectById(variables.projectId);
            const item: FakeItem = {
                id: `PVTI_${state.nextItemId}`,
                kind: 'draft',
                title: variables.title ?? '',
                body: variables.body ?? '',
            };
            state.nextItemId += 1;
            project.items.push(item);
            return { addProjectV2DraftIssue: { projectItem: { id: item.id } } };
        }
        if (query.includes('addProjectV2ItemById')) {
            const project = projectById(variables.projectId);
            const contentId = variables.contentId ?? '';
            const existing = project.items.find((item) => item.contentId === contentId);
            if (existing !== undefined) {
                return { addProjectV2ItemById: { item: { id: existing.id } } };
            }
            const issue = state.issues.find((candidate) => candidate.id === contentId);
            const pullRequest = state.pullRequests.find((candidate) => candidate.id === contentId);
            if (issue === undefined && pullRequest === undefined) {
                throw new Error(`unknown content id ${contentId}`);
            }
            const item: FakeItem = {
                id: `PVTI_${state.nextItemId}`,
                kind: issue === undefined ? 'pr' : 'issue',
                contentId,
                number: (issue ?? pullRequest)?.number,
            };
            state.nextItemId += 1;
            project.items.push(item);
            return { addProjectV2ItemById: { item: { id: item.id } } };
        }
        throw new Error(`unexpected mutation ${query}`);
    };

    const queryResult = (query: string, variables: Record<string, string>): unknown => {
        if (query.includes('planningStatuses')) {
            if (state.liveStatuses === null) {
                return { repository: { planningStatuses: null } };
            }
            const pageSize = options.planningStatusPageSize ?? state.liveStatuses.length;
            const offset = variables.cursor === undefined ? 0 : Number(variables.cursor);
            const page = state.liveStatuses.slice(offset, offset + pageSize);
            const next = offset + page.length;
            const hasNextPage = next < state.liveStatuses.length;
            return {
                repository: {
                    planningStatuses: {
                        nodes: page.map((name) => ({ name })),
                        pageInfo: { hasNextPage, endCursor: hasNextPage ? String(next) : null },
                    },
                },
            };
        }
        if (query.includes('fields(first:60')) {
            const project = state.projects.find((candidate) => candidate.number === Number(variables.number));
            if (project === undefined) {
                throw new Error(`unknown project number ${String(variables.number)}`);
            }
            const nodes =
                project.statusOptions === null
                    ? []
                    : [
                          {
                              name: 'Status',
                              options: project.statusOptions.map((name) => ({ name })),
                          },
                      ];
            return {
                user: {
                    projectV2: {
                        fields: {
                            nodes,
                            pageInfo: { hasNextPage: false, endCursor: null },
                        },
                    },
                },
            };
        }
        if (query.includes('workflows(first:50')) {
            const project = state.projects.find((candidate) => candidate.number === Number(variables.number));
            if (project === undefined) {
                throw new Error(`unknown project number ${String(variables.number)}`);
            }
            const pageSize = options.workflowPageSize ?? project.workflows.length;
            const offset = variables.cursor === undefined ? 0 : Number(variables.cursor);
            const page = project.workflows.slice(offset, offset + pageSize);
            const next = offset + page.length;
            const hasNextPage = next < project.workflows.length;
            return {
                user: {
                    projectV2: {
                        workflows: {
                            nodes: page.map((workflow) => ({
                                name: workflow.name,
                                enabled: workflow.enabled,
                            })),
                            pageInfo: { hasNextPage, endCursor: hasNextPage ? String(next) : null },
                        },
                    },
                },
            };
        }
        if (query.includes('projectsV2(first:100')) {
            const pageSize = options.pageSize ?? 100;
            const offset = variables.cursor === undefined ? 0 : Number(variables.cursor);
            const page = state.projects.slice(offset, offset + pageSize);
            const next = offset + page.length;
            const hasNextPage = next < state.projects.length;
            return {
                user: {
                    id: state.ownerId,
                    projectsV2: {
                        nodes: page.map(projectFields),
                        pageInfo: { hasNextPage, endCursor: hasNextPage ? String(next) : null },
                    },
                },
            };
        }
        if (query.includes('repositories(first:100')) {
            const project = state.projects.find((candidate) => candidate.number === Number(variables.number));
            if (project === undefined) {
                throw new Error(`unknown project number ${String(variables.number)}`);
            }
            return {
                user: {
                    projectV2: {
                        repositories: {
                            nodes: project.repositories.map((nameWithOwner) => ({ nameWithOwner })),
                            pageInfo: { hasNextPage: false, endCursor: null },
                        },
                    },
                },
            };
        }
        if (query.includes('projectV2(number:$number)')) {
            const project = state.projects.find((candidate) => candidate.number === Number(variables.number));
            return { user: { projectV2: project === undefined ? null : projectFields(project) } };
        }
        if (query.includes('issue(number:$number)')) {
            const issue = state.issues.find((candidate) => candidate.number === Number(variables.number));
            return {
                repository: {
                    issue:
                        issue === undefined
                            ? null
                            : {
                                  id: issue.id,
                                  status:
                                      issue.status === null || issue.status === undefined
                                          ? null
                                          : { name: issue.status },
                              },
                },
            };
        }
        if (query.includes('pullRequest(number:$number)')) {
            const pullRequest = state.pullRequests.find((candidate) => candidate.number === Number(variables.number));
            return { repository: { pullRequest: pullRequest === undefined ? null : { id: pullRequest.id } } };
        }
        if (query.includes('repository(owner:')) {
            return { repository: { id: state.repositoryId } };
        }
        throw new Error(`unexpected query ${query}`);
    };

    const gh: Gh = (args) => {
        calls.push(args);
        const parsed = parseGraphqlArgs(args);
        const failure = options.failOn?.({ query: parsed.query, variables: parsed.variables });
        if (failure !== undefined) {
            throw new Error(failure);
        }
        let data: unknown;
        if (parsed.query.startsWith('mutation')) {
            data = mutate(parsed.query, parsed.variables);
        } else {
            data = queryResult(parsed.query, parsed.variables);
        }
        return JSON.stringify({ data });
    };

    return { gh, calls, state };
}

function parseGraphqlArgs(args: string[]): { query: string; variables: Record<string, string> } {
    if (args[0] !== 'api' || args[1] !== 'graphql') {
        throw new Error(`unexpected gh call ${args.join(' ')}`);
    }
    let query = '';
    const variables: Record<string, string> = {};
    for (let index = 2; index < args.length; index += 2) {
        const flag = args[index];
        const pair = args[index + 1];
        if (pair === undefined || (flag !== '-f' && flag !== '-F')) {
            throw new Error(`malformed gh call ${args.join(' ')}`);
        }
        const separator = pair.indexOf('=');
        if (separator < 0) {
            throw new Error(`malformed gh variable ${pair}`);
        }
        const name = pair.slice(0, separator);
        const value = pair.slice(separator + 1);
        if (name === 'query') {
            query = value;
        } else {
            variables[name] = value;
        }
    }
    return { query, variables };
}

function mutationQueries(calls: string[][]): string[] {
    return calls.map((args) => parseGraphqlArgs(args).query).filter((query) => query.startsWith('mutation'));
}

function copyQueries(calls: string[][]): string[] {
    return calls.map((args) => parseGraphqlArgs(args).query).filter((query) => query.includes('copyProjectV2'));
}

function depsFor(gh: Gh, logs: string[], order: string[] = []): SessionBoardCliDeps {
    const session = { env: {}, dispose: () => order.push('dispose') };
    return {
        bindLauncher: () => order.push('bind'),
        authenticate: () => {
            order.push('authenticate');
            return { session };
        },
        createGh: (received) => {
            order.push('createGh');
            expect(received).toBe(session);
            return (args) => {
                order.push('gh');
                return gh(args);
            };
        },
        log: (message) => logs.push(message),
    };
}

function createdBoard(backend: ReturnType<typeof fakeGithub>, title: string): FakeProject {
    const board = backend.state.projects.find((project) => project.title === title);
    if (board === undefined) {
        throw new Error(`no project titled "${title}"`);
    }
    return board;
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('session-board argument parsing', () => {
    it('recognises help only as a standalone request or immediately after the subcommand', () => {
        expect(parseSessionBoardArgs(['--help'])).toEqual({ command: 'help' });
        expect(parseSessionBoardArgs(['open', '--help'])).toEqual({ command: 'help' });
        expect(parseSessionBoardArgs(['retire', '--help'])).toEqual({ command: 'help' });
        expect(parseSessionBoardArgs(['add-draft', '10', 'Title', '--body', '--help'])).toEqual({
            command: 'add-draft',
            board: 10,
            title: 'Title',
            body: '--help',
        });
        expect(parseSessionBoardArgs(['open', 'Title', '--draft', '--help'])).toEqual({
            command: 'open',
            title: 'Title',
            issues: [],
            drafts: ['--help'],
        });
        expect(() => parseSessionBoardArgs(['open', 'Title', '--help'])).toThrow(/usage: pnpm session-board/);
    });

    it('parses open with repeated issue and draft options', () => {
        expect(
            parseSessionBoardArgs(['open', '  My session  ', '--issue', '7', '--draft', ' Draft one ', '--issue', '8'])
        ).toEqual({
            command: 'open',
            title: 'My session',
            issues: [7, 8],
            drafts: ['Draft one'],
        });
        expect(parseSessionBoardArgs(['open', 'Empty'])).toEqual({
            command: 'open',
            title: 'Empty',
            issues: [],
            drafts: [],
        });
    });

    it('parses add-draft with an optional body', () => {
        expect(parseSessionBoardArgs(['add-draft', '10', 'Draft title'])).toEqual({
            command: 'add-draft',
            board: 10,
            title: 'Draft title',
            body: '',
        });
        expect(parseSessionBoardArgs(['add-draft', '10', 'Draft title', '--body', 'line one\nline two'])).toEqual({
            command: 'add-draft',
            board: 10,
            title: 'Draft title',
            body: 'line one\nline two',
        });
    });

    it('parses add-issues and add-pr board references', () => {
        expect(
            parseSessionBoardArgs(['add-issues', 'https://github.com/users/jcosta33/projects/10/', '7', '8'])
        ).toEqual({ command: 'add-issues', board: 10, issues: [7, 8] });
        expect(parseSessionBoardArgs(['add-pr', '10', '20'])).toEqual({
            command: 'add-pr',
            board: 10,
            pullRequests: [20],
        });
        expect(parseSessionBoardArgs(['list'])).toEqual({ command: 'list' });
        expect(parseSessionBoardArgs(['retire', '10'])).toEqual({ command: 'retire', board: 10 });
    });

    it('rejects syntax errors with the usage text', () => {
        for (const args of [
            [],
            ['open'],
            ['open', 'Title', '--issue', 'abc'],
            ['open', 'Title', '--issue'],
            ['open', 'Title', '--draft', '   '],
            ['open', 'Title', '--unknown', '1'],
            ['open', 'Title', '--issue', '7', '--issue', '7'],
            ['open', 'Title', '--draft', 'One', '--draft', 'One'],
            ['add-issues', '10'],
            ['add-issues', '10', '0'],
            ['add-issues', '10', '7', '7'],
            ['add-pr', '10', 'not-a-number'],
            ['add-pr', '10', '20', '20'],
            ['add-draft', '10'],
            ['add-draft', '10', 'Title', '--body'],
            ['add-draft', '10', 'Title', 'extra'],
            ['list', 'extra'],
            ['retire'],
            ['retire', '10', 'extra'],
            ['unknown', '10'],
        ]) {
            expect(() => parseSessionBoardArgs(args), JSON.stringify(args)).toThrow(/usage: pnpm session-board/);
        }
    });

    it('rejects invalid board references', () => {
        expect(() => parseBoardReference('0')).toThrow(/invalid session board reference/);
        expect(() => parseBoardReference('abc')).toThrow(/invalid session board reference/);
        expect(() => parseBoardReference('https://github.com/orgs/jcosta33/projects/10')).toThrow(
            /invalid session board reference/
        );
        expect(() => parseBoardReference('https://github.com/jcosta33/sourdaw/projects/10')).toThrow(
            /invalid session board reference/
        );
        expect(() => parseBoardReference('https://github.com/users/someone/projects/10')).toThrow(
            /invalid session board reference/
        );
        expect(() => parseBoardReference('https://github.com/users/jcosta33/projects/10/extra')).toThrow(
            /invalid session board reference/
        );
    });

    it('parses only the exact user project URL and decimal numbers', () => {
        expect(parseBoardReference('10')).toBe(10);
        expect(parseBoardReference('https://github.com/users/jcosta33/projects/10')).toBe(10);
        expect(parseBoardReference('https://github.com/users/jcosta33/projects/10/')).toBe(10);
    });

    it('rejects an overlong or control-character title', () => {
        expect(() => parseSessionBoardArgs(['open', 'x'.repeat(101)])).toThrow(/at most 100 characters/);
        expect(() => parseSessionBoardArgs(['open', 'line\nbreak'])).toThrow(/control characters or newlines/);
        expect(() => parseSessionBoardArgs(['add-draft', '10', 'tab\there'])).toThrow(/control characters or newlines/);
        expect(() => parseSessionBoardArgs(['open', '   '])).toThrow(/must not be empty/);
    });
});

describe('session-board marker', () => {
    it('matches the session board marker prefix and excludes legacy descriptions', () => {
        expect(isSessionBoard(SESSION_BOARD_MARKER)).toBe(true);
        expect(isSessionBoard('Sourdaw session board: custom text')).toBe(true);
        expect(isSessionBoard(null)).toBe(false);
        expect(isSessionBoard('')).toBe(false);
        expect(isSessionBoard('Sourdaw · Legacy board')).toBe(false);
        expect(isSessionBoard('Template: a Sourdaw orchestrator session board.')).toBe(false);
    });
});

describe('session-board launcher binding', () => {
    const binding = {
        resolvedCwd: '/repo',
        resolvedPrimaryRoot: '/repo',
        executingFile: '/snapshot/scripts/sessionBoard.ts',
        executingSource: 'source',
        originSource: 'source' as string | undefined,
    };

    it('admits the protected primary root with the pinned source', () => {
        expect(() => assertTrustedSessionBoardLauncherBinding(binding)).not.toThrow();
        expect(() => assertTrustedSessionBoardLauncherBinding({ ...binding, originSource: undefined })).toThrow(
            'scripts/sessionBoard.ts has no blob on origin/main; refusing to run an unverifiable copy'
        );
    });

    it('refuses a lane worktree even with forged launcher env', () => {
        expect(() =>
            assertTrustedSessionBoardLauncherBinding({
                ...binding,
                resolvedCwd: '/repo/.agents/worktrees/agent-1-x',
            })
        ).toThrow(/must be launched from the protected primary checkout/);
    });

    it('refuses an executing source that diverges from the pinned origin blob', () => {
        expect(() => assertTrustedSessionBoardLauncherBinding({ ...binding, executingSource: 'mutated' })).toThrow(
            /does not match origin\/main; refusing to run a mutated copy/
        );
    });
});

describe('session-board trusted runtime', () => {
    it('refuses to run outside the protected primary launcher', () => {
        expect(() => trustedSessionBoardRuntime({})).toThrow(/protected primary checkout launcher/);
        expect(() =>
            trustedSessionBoardRuntime({
                SOURDAW_TRUSTED_PRIMARY_ROOT: '/repo',
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
                SOURDAW_TRUSTED_GH_PATH: '/usr/local/bin/gh',
            })
        ).toThrow(/protected primary checkout launcher/);
        expect(() =>
            trustedSessionBoardRuntime({
                SOURDAW_TRUSTED_PRIMARY_ROOT: 'relative/repo',
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
                SOURDAW_TRUSTED_GH_PATH: '/usr/local/bin/gh',
                SOURDAW_TRUSTED_ORIGIN_COMMIT: 'a'.repeat(40),
            })
        ).toThrow(/protected primary checkout launcher/);
    });

    it('accepts the launcher environment', () => {
        expect(
            trustedSessionBoardRuntime({
                SOURDAW_TRUSTED_PRIMARY_ROOT: '/repo',
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
                SOURDAW_TRUSTED_GH_PATH: '/usr/local/bin/gh',
                SOURDAW_TRUSTED_ORIGIN_COMMIT: 'a'.repeat(40),
            })
        ).toEqual({
            primaryRoot: '/repo',
            gitPath: '/usr/bin/git',
            ghPath: '/usr/local/bin/gh',
            originCommit: 'a'.repeat(40),
        });
    });
});

describe('session-board cli wiring', () => {
    it('binds the launcher, authenticates, uses the session and disposes it last', async () => {
        const backend = fakeGithub();
        const logs: string[] = [];
        const order: string[] = [];
        await expect(runSessionBoardCli(['list'], depsFor(backend.gh, logs, order))).resolves.toBe(0);
        expect(order).toEqual(['bind', 'authenticate', 'createGh', 'gh', 'dispose']);
    });

    it('refuses syntax errors before binding or authenticating', async () => {
        const order: string[] = [];
        const deps = depsFor(
            () => {
                throw new Error('gh must not be called');
            },
            [],
            order
        );
        await expect(runSessionBoardCli(['open'], deps)).rejects.toThrow(/usage: pnpm session-board/);
        expect(order).toEqual([]);
    });

    it('answers --help before the launcher environment', async () => {
        const order: string[] = [];
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const deps = depsFor(
            () => {
                throw new Error('gh must not be called');
            },
            [],
            order
        );
        await expect(runSessionBoardCli(['--help'], deps)).resolves.toBe(0);
        expect(order).toEqual([]);
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/^usage: pnpm session-board/));
    });

    it('disposes the session even when the command refuses after authentication', async () => {
        const backend = fakeGithub({ projects: [boardProject(10, { shortDescription: null })] });
        const logs: string[] = [];
        const order: string[] = [];
        await expect(runSessionBoardCli(['retire', '10'], depsFor(backend.gh, logs, order))).rejects.toThrow(
            /not a Sourdaw session board/
        );
        expect(order).toEqual(['bind', 'authenticate', 'createGh', 'gh', 'dispose']);
    });
});

describe('session-board guards', () => {
    it('refuses the template, legacy and marker-less projects for every mutation', async () => {
        const legacy = boardProject(2, {
            id: 'PVT_legacy',
            title: 'Sourdaw · Legacy board',
            shortDescription: null,
            repositories: [],
        });
        const template = templateProject();
        const backend = fakeGithub({
            projects: [legacy, template],
            issues: [{ id: 'I_issue_7', number: 7 }],
            pullRequests: [{ id: 'PR_9', number: 9 }],
        });
        for (const args of [
            ['add-issues', '2', '7'],
            ['add-draft', '2', 'Draft'],
            ['add-pr', '2', '9'],
            ['retire', '2'],
        ]) {
            await expect(runSessionBoardCli(args, depsFor(backend.gh, [], []))).rejects.toThrow(
                /not a Sourdaw session board/
            );
        }
        // The template title (and its non-session description) is refused as well.
        await expect(runSessionBoardCli(['retire', '42'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /not a Sourdaw session board/
        );
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses add-* on a closed session board but retires it as a no-op', async () => {
        const closed = boardProject(11, { closed: true });
        const backend = fakeGithub({
            projects: [closed],
            issues: [{ id: 'I_issue_7', number: 7 }],
        });
        await expect(runSessionBoardCli(['add-issues', '11', '7'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /session board #11 is closed/
        );
        await expect(runSessionBoardCli(['add-draft', '11', 'Draft'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /session board #11 is closed/
        );
        await expect(runSessionBoardCli(['add-pr', '11', '9'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /session board #11 is closed/
        );
        expect(mutationQueries(backend.calls)).toEqual([]);

        const logs: string[] = [];
        await expect(runSessionBoardCli(['retire', '11'], depsFor(backend.gh, logs, []))).resolves.toBe(0);
        expect(logs).toEqual([`session board #11 is already closed: ${closed.url}`]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('retires an open session board by closing only the project', async () => {
        const board = boardProject(10);
        const issue = { id: 'I_issue_7', number: 7, status: 'In progress' };
        const backend = fakeGithub({ projects: [board], issues: [issue] });
        const logs: string[] = [];
        await expect(runSessionBoardCli(['retire', '10'], depsFor(backend.gh, logs, []))).resolves.toBe(0);
        expect(board.closed).toBe(true);
        expect(logs).toEqual([`closed session board #10: ${board.url}`]);
        const mutations = mutationQueries(backend.calls);
        expect(mutations).toHaveLength(1);
        expect(mutations[0]).toContain('updateProjectV2(input:{projectId:$projectId,closed:true})');
        expect(mutations.join(' ')).not.toContain('setIssueStatus');
        expect(mutations.join(' ')).not.toContain('Issue');
        expect(issue.status).toBe('In progress');
        expect(board.items).toEqual([]);
    });

    it('refuses retire on a missing project', async () => {
        const backend = fakeGithub({ projects: [] });
        await expect(runSessionBoardCli(['retire', '99'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /project #99 was not found/
        );
        expect(mutationQueries(backend.calls)).toEqual([]);
    });
});

describe('session-board open', () => {
    it('creates an empty private board copied from the titled template and relinks the repository', async () => {
        const backend = fakeGithub({ projects: [templateProject({ number: 37, id: 'PVT_any' })] });
        const logs: string[] = [];
        await expect(runSessionBoardCli(['open', '  Empty session  '], depsFor(backend.gh, logs, []))).resolves.toBe(0);
        const board = createdBoard(backend, 'Empty session');
        expect(board.shortDescription).toBe(SESSION_BOARD_MARKER);
        expect(board.closed).toBe(false);
        expect(board.repositories).toEqual([REPOSITORY]);
        expect(board.items).toEqual([]);
        expect(backend.state.copyRequests).toEqual([
            { templateId: 'PVT_any', ownerId: OWNER_ID, title: 'Empty session', includeDraftIssues: 'false' },
        ]);
        expect(logs).toEqual([`created session board #${board.number}: ${board.url}`]);
        expect(backend.calls.flat().join(' ')).not.toContain('public');
        expect(backend.calls.flat().join(' ')).not.toContain('setIssueStatus');
        expect(backend.calls.map((args) => parseGraphqlArgs(args).query).join(' ')).not.toContain('issue(number');
    });

    it('adds drafts first and then issues, after validating them', async () => {
        const issues = [
            { id: 'I_issue_7', number: 7 },
            { id: 'I_issue_8', number: 8 },
        ];
        const backend = fakeGithub({ projects: [templateProject()], issues });
        const logs: string[] = [];
        await expect(
            runSessionBoardCli(
                ['open', 'With items', '--draft', 'Draft one', '--issue', '7', '--draft', 'Draft two', '--issue', '8'],
                depsFor(backend.gh, logs, [])
            )
        ).resolves.toBe(0);
        const board = createdBoard(backend, 'With items');
        expect(board.items).toEqual([
            expect.objectContaining({ kind: 'draft', title: 'Draft one', body: '' }),
            expect.objectContaining({ kind: 'draft', title: 'Draft two', body: '' }),
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_7', number: 7 }),
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_8', number: 8 }),
        ]);
        expect(logs).toEqual([`created session board #${board.number}: ${board.url}`]);
        const queries = backend.calls.map((args) => parseGraphqlArgs(args).query);
        const copyIndex = queries.findIndex((query) => query.includes('copyProjectV2'));
        const lastIssueValidation = Math.max(
            queries.findIndex((query) => query.includes('issue(number:$number)') && query.includes('$number'))
        );
        expect(copyIndex).toBeGreaterThan(lastIssueValidation);
        expect(
            mutationQueries(backend.calls).map((query) => {
                if (query.includes('copyProjectV2')) {
                    return 'copyProjectV2';
                }
                if (query.includes('linkProjectV2ToRepository')) {
                    return 'linkProjectV2ToRepository';
                }
                if (query.includes('addProjectV2DraftIssue')) {
                    return 'addProjectV2DraftIssue';
                }
                if (query.includes('addProjectV2ItemById')) {
                    return 'addProjectV2ItemById';
                }
                if (query.includes('updateProjectV2')) {
                    return 'updateProjectV2';
                }
                return 'other';
            })
        ).toEqual([
            'copyProjectV2',
            'updateProjectV2',
            'linkProjectV2ToRepository',
            'addProjectV2DraftIssue',
            'addProjectV2DraftIssue',
            'addProjectV2ItemById',
            'addProjectV2ItemById',
        ]);
    });

    it('refuses a case-insensitive title collision with any owned project, open or closed', async () => {
        const existing = boardProject(20, {
            title: 'Existing session',
            closed: true,
            shortDescription: null,
        });
        const backend = fakeGithub({ projects: [existing, templateProject()] });
        await expect(runSessionBoardCli(['open', '  EXISTING SESSION  '], depsFor(backend.gh, [], []))).rejects.toThrow(
            /already exists as #20/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);

        const templateCollision = fakeGithub({ projects: [templateProject()] });
        await expect(
            runSessionBoardCli(['open', SESSION_BOARD_TEMPLATE_TITLE], depsFor(templateCollision.gh, [], []))
        ).rejects.toThrow(/already exists as #42/);
        expect(copyQueries(templateCollision.calls)).toEqual([]);
    });

    it('validates issues, template and repository link before the copy', async () => {
        const missingIssue = fakeGithub({ projects: [templateProject()] });
        await expect(
            runSessionBoardCli(['open', 'Session', '--issue', '999'], depsFor(missingIssue.gh, [], []))
        ).rejects.toThrow(/issue #999 does not exist in jcosta33\/sourdaw/);
        expect(copyQueries(missingIssue.calls)).toEqual([]);

        const missingTemplate = fakeGithub({ projects: [boardProject(10)] });
        await expect(runSessionBoardCli(['open', 'Session'], depsFor(missingTemplate.gh, [], []))).rejects.toThrow(
            /no user-level project of jcosta33 is titled exactly/
        );
        expect(copyQueries(missingTemplate.calls)).toEqual([]);

        const closedTemplate = fakeGithub({ projects: [templateProject({ closed: true })] });
        await expect(runSessionBoardCli(['open', 'Session'], depsFor(closedTemplate.gh, [], []))).rejects.toThrow(
            /template project #42 is closed/
        );
        expect(copyQueries(closedTemplate.calls)).toEqual([]);

        const unlinkedTemplate = fakeGithub({ projects: [templateProject({ repositories: [] })] });
        await expect(runSessionBoardCli(['open', 'Session'], depsFor(unlinkedTemplate.gh, [], []))).rejects.toThrow(
            /not linked to jcosta33\/sourdaw/
        );
        expect(copyQueries(unlinkedTemplate.calls)).toEqual([]);
    });

    it('refuses duplicate or invalid inputs before binding or copying', async () => {
        const order: string[] = [];
        const deps = depsFor(
            () => {
                throw new Error('gh must not be called');
            },
            [],
            order
        );
        await expect(runSessionBoardCli(['open', 'Session', '--issue', '7', '--issue', '7'], deps)).rejects.toThrow(
            /listed more than once/
        );
        await expect(
            runSessionBoardCli(['open', 'Session', '--draft', 'Same', '--draft', 'Same'], deps)
        ).rejects.toThrow(/listed more than once/);
        expect(order).toEqual([]);
    });

    it('names the created board and completed steps when a post-copy step fails', async () => {
        const issues = [{ id: 'I_issue_7', number: 7 }];
        const backend = fakeGithub({
            projects: [templateProject()],
            issues,
            failOn: ({ query, variables }) =>
                query.includes('addProjectV2DraftIssue') && variables.title === 'Draft two'
                    ? 'simulated GraphQL failure'
                    : undefined,
        });
        let message = '';
        try {
            await runSessionBoardCli(
                ['open', 'Partial session', '--draft', 'Draft one', '--draft', 'Draft two', '--issue', '7'],
                depsFor(backend.gh, [], [])
            );
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
        }
        const board = backend.state.projects.find((project) => project.title === 'Partial session');
        expect(board).toBeDefined();
        expect(board?.shortDescription).toBe(SESSION_BOARD_MARKER);
        expect(board?.items).toEqual([expect.objectContaining({ kind: 'draft', title: 'Draft one' })]);
        expect(message).toContain('session board #43 (https://github.com/users/jcosta33/projects/43)');
        expect(message).toContain('draft "Draft one" added');
        expect(message).toContain('not rolled back');
        expect(message).toContain('simulated GraphQL failure');
        expect(message).not.toContain('issue #7 added');
    });

    it('pages through all owner projects to find collisions and the template', async () => {
        const projects = [
            boardProject(1, { shortDescription: null, title: 'Legacy one', closed: true }),
            boardProject(2, { shortDescription: null, title: 'Legacy two' }),
            templateProject({ number: 3 }),
        ];
        const backend = fakeGithub({ projects, pageSize: 1 });
        await expect(runSessionBoardCli(['open', 'Paged session'], depsFor(backend.gh, [], []))).resolves.toBe(0);
        expect(backend.state.projects.some((project) => project.title === 'Paged session')).toBe(true);

        const collide = fakeGithub({
            projects: [
                boardProject(1, { shortDescription: null, title: 'Late legacy' }),
                templateProject({ number: 3 }),
            ],
            pageSize: 1,
        });
        await expect(runSessionBoardCli(['open', 'late legacy'], depsFor(collide.gh, [], []))).rejects.toThrow(
            /already exists as #1/
        );
    });
});

describe('session-board add-issues', () => {
    it('adds issues by node id and is idempotent across repeated calls', async () => {
        const board = boardProject(10);
        const issues = [
            { id: 'I_issue_7', number: 7 },
            { id: 'I_issue_8', number: 8 },
        ];
        const backend = fakeGithub({ projects: [board], issues });
        const logs: string[] = [];
        await expect(runSessionBoardCli(['add-issues', '10', '7', '8'], depsFor(backend.gh, logs, []))).resolves.toBe(
            0
        );
        expect(board.items).toEqual([
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_7', number: 7 }),
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_8', number: 8 }),
        ]);
        expect(logs[0]).toContain('session board #10');
        expect(logs[0]).toContain(board.url);

        await expect(
            runSessionBoardCli(['add-issues', board.url, '7', '8'], depsFor(backend.gh, logs, []))
        ).resolves.toBe(0);
        expect(board.items).toHaveLength(2);
        expect(mutationQueries(backend.calls)).toHaveLength(4);
        expect(mutationQueries(backend.calls).join(' ')).not.toContain('setIssueStatus');
        expect(issues.map((issue) => issue.number)).toEqual([7, 8]);
        expect(logs[1]).toContain(board.url);
    });

    it('validates every issue before adding any of them', async () => {
        const board = boardProject(10);
        const backend = fakeGithub({ projects: [board], issues: [{ id: 'I_issue_7', number: 7 }] });
        await expect(runSessionBoardCli(['add-issues', '10', '7', '999'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /issue #999 does not exist/
        );
        expect(board.items).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });
});

describe('session-board add-draft', () => {
    it('creates a project-only draft with its title and body', async () => {
        const board = boardProject(10);
        const backend = fakeGithub({ projects: [board] });
        const logs: string[] = [];
        await expect(
            runSessionBoardCli(
                ['add-draft', '10', 'Sketch the flow', '--body', 'line one\nline two'],
                depsFor(backend.gh, logs, [])
            )
        ).resolves.toBe(0);
        expect(board.items).toEqual([
            expect.objectContaining({ kind: 'draft', title: 'Sketch the flow', body: 'line one\nline two' }),
        ]);
        expect(logs[0]).toContain('session board #10');
        expect(logs[0]).toContain(board.url);
        expect(mutationQueries(backend.calls)).toHaveLength(1);
        expect(mutationQueries(backend.calls)[0]).toContain('addProjectV2DraftIssue');
    });

    it('creates a draft with an empty body by default', async () => {
        const board = boardProject(10);
        const backend = fakeGithub({ projects: [board] });
        await expect(runSessionBoardCli(['add-draft', '10', 'Draft'], depsFor(backend.gh, [], []))).resolves.toBe(0);
        expect(board.items).toEqual([expect.objectContaining({ kind: 'draft', title: 'Draft', body: '' })]);
    });
});

describe('session-board add-pr', () => {
    it('adds the pull request node id and refuses issue numbers', async () => {
        const board = boardProject(10);
        const issues = [{ id: 'I_issue_7', number: 7 }];
        const pullRequests = [{ id: 'PR_9', number: 9 }];
        const backend = fakeGithub({ projects: [board], issues, pullRequests });
        await expect(runSessionBoardCli(['add-pr', '10', '7'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /pull request #7 does not exist/
        );
        expect(board.items).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);

        const logs: string[] = [];
        await expect(runSessionBoardCli(['add-pr', '10', '9'], depsFor(backend.gh, logs, []))).resolves.toBe(0);
        expect(board.items).toEqual([expect.objectContaining({ kind: 'pr', contentId: 'PR_9', number: 9 })]);
        expect(logs[0]).toContain('session board #10');
        expect(logs[0]).toContain(board.url);
    });
});

describe('session-board list', () => {
    it('lists only marked session boards, open and closed, and never the template or legacy boards', async () => {
        const openBoard = boardProject(10, { title: 'Open board' });
        const closedBoard = boardProject(11, { title: 'Closed board', closed: true });
        const customBoard = boardProject(12, {
            title: 'Custom marker',
            shortDescription: 'Sourdaw session board: hand-written variant',
        });
        const legacy = boardProject(2, {
            title: 'Sourdaw · Legacy board',
            shortDescription: null,
        });
        const backend = fakeGithub({
            projects: [templateProject(), legacy, openBoard, closedBoard, customBoard],
        });
        const logs: string[] = [];
        await expect(runSessionBoardCli(['list'], depsFor(backend.gh, logs, []))).resolves.toBe(0);
        expect(logs).toEqual([
            `#10 open Open board ${openBoard.url}`,
            `#11 closed Closed board ${closedBoard.url}`,
            `#12 open Custom marker ${customBoard.url}`,
        ]);
        expect(logs.join('\n')).not.toContain(SESSION_BOARD_TEMPLATE_TITLE);
        expect(logs.join('\n')).not.toContain('Legacy board');
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('prints nothing when no project carries the marker', async () => {
        const backend = fakeGithub({
            projects: [templateProject(), boardProject(2, { shortDescription: null })],
        });
        const logs: string[] = [];
        await expect(runSessionBoardCli(['list'], depsFor(backend.gh, logs, []))).resolves.toBe(0);
        expect(logs).toEqual([]);
    });
});

describe('session-board status validation', () => {
    it('refuses open before copy when template Status options do not cover the live planning statuses', async () => {
        const template = templateProject({
            statusOptions: ['Backlog', 'Todo', 'In progress', 'In review', 'Done', 'Not planned'],
        });
        const backend = fakeGithub({ projects: [template] });
        await expect(runSessionBoardCli(['open', 'Coverage'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /Status options are missing live issue statuses "Draft", "Duplicate"/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses add-issues on coverage failure before reading or adding any issue', async () => {
        const board = boardProject(10, { statusOptions: ['Todo', 'Done'] });
        const backend = fakeGithub({ projects: [board], issues: [{ id: 'I_issue_7', number: 7 }] });
        await expect(runSessionBoardCli(['add-issues', '10', '7'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /session board #10 Status options are missing live issue statuses/
        );
        expect(backend.calls.some((args) => parseGraphqlArgs(args).query.includes('issue(number:$number)'))).toBe(
            false
        );
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('matches Status options and native status names only after trimming, lowercasing and collapsing whitespace', async () => {
        const template = templateProject({
            statusOptions: [
                'draft',
                'Backlog',
                'Todo',
                'IN  PROGRESS',
                'in review',
                'Done',
                'Not planned',
                'Duplicate',
            ],
        });
        const backend = fakeGithub({
            projects: [template],
            issues: [{ id: 'I_issue_7', number: 7, status: '  in   progress  ' }],
        });
        await expect(
            runSessionBoardCli(['open', 'Normalized', '--issue', '7'], depsFor(backend.gh, [], []))
        ).resolves.toBe(0);
        expect(createdBoard(backend, 'Normalized').items).toEqual([
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_7', number: 7 }),
        ]);
    });

    it('refuses punctuation, full-width and emoji status variants under its conservative matcher', async () => {
        for (const variant of ['To-Do', 'Ｔｏｄｏ', '🚀 Todo']) {
            const template = templateProject({
                statusOptions: DEFAULT_STATUS_OPTIONS.map((name) => (name === 'Todo' ? variant : name)),
            });
            const backend = fakeGithub({ projects: [template] });
            await expect(runSessionBoardCli(['open', 'Variant'], depsFor(backend.gh, [], []))).rejects.toThrow(
                /Status options are missing live issue statuses "Todo"/
            );
            expect(copyQueries(backend.calls)).toEqual([]);
        }

        const backend = fakeGithub({
            projects: [templateProject()],
            issues: [{ id: 'I_issue_7', number: 7, status: 'To-Do' }],
        });
        await expect(
            runSessionBoardCli(['open', 'Variant issue', '--issue', '7'], depsFor(backend.gh, [], []))
        ).rejects.toThrow(/refusing to add issue #7: native status "To-Do" matches no board Status option/);
        expect(copyQueries(backend.calls)).toEqual([]);
    });

    it('refuses open before copy for an issue whose native status is unset', async () => {
        const backend = fakeGithub({
            projects: [templateProject()],
            issues: [{ id: 'I_issue_7', number: 7, status: null }],
        });
        await expect(
            runSessionBoardCli(['open', 'Unset status', '--issue', '7'], depsFor(backend.gh, [], []))
        ).rejects.toThrow(/refusing to add issue #7: its native status is unset/);
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses open before copy for an issue native status with no matching Status option', async () => {
        const backend = fakeGithub({
            projects: [templateProject()],
            issues: [{ id: 'I_issue_7', number: 7, status: 'Blocked' }],
        });
        await expect(
            runSessionBoardCli(['open', 'Unmatched status', '--issue', '7'], depsFor(backend.gh, [], []))
        ).rejects.toThrow(/refusing to add issue #7: native status "Blocked" matches no board Status option/);
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses add-issues before adding anything when any issue native status is unset or unmatched', async () => {
        for (const [status, pattern] of [
            [null, /refusing to add issue #8: its native status is unset/],
            ['Blocked', /refusing to add issue #8: native status "Blocked" matches no board Status option/],
        ] as const) {
            const board = boardProject(10);
            const backend = fakeGithub({
                projects: [board],
                issues: [
                    { id: 'I_issue_7', number: 7 },
                    { id: 'I_issue_8', number: 8, status },
                ],
            });
            await expect(
                runSessionBoardCli(['add-issues', '10', '7', '8'], depsFor(backend.gh, [], []))
            ).rejects.toThrow(pattern);
            expect(board.items).toEqual([]);
            expect(mutationQueries(backend.calls)).toEqual([]);
        }
    });

    it('allows add-issues whose native statuses match the Draft and Duplicate options', async () => {
        const board = boardProject(10);
        const issues = [
            { id: 'I_issue_7', number: 7, status: 'Draft' },
            { id: 'I_issue_8', number: 8, status: 'Duplicate' },
        ];
        const backend = fakeGithub({ projects: [board], issues });
        await expect(runSessionBoardCli(['add-issues', '10', '7', '8'], depsFor(backend.gh, [], []))).resolves.toBe(0);
        expect(board.items).toEqual([
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_7', number: 7 }),
            expect.objectContaining({ kind: 'issue', contentId: 'I_issue_8', number: 8 }),
        ]);
    });

    it('fails closed before copy when the template has no single-select Status field', async () => {
        const backend = fakeGithub({ projects: [templateProject({ statusOptions: null })] });
        await expect(runSessionBoardCli(['open', 'No Status field'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /project #42 has no single-select Status field/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('fails closed before copy when live planning statuses are unavailable', async () => {
        const backend = fakeGithub({ projects: [templateProject()], liveStatuses: null });
        await expect(runSessionBoardCli(['open', 'No live statuses'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /live issue planning statuses are unavailable for jcosta33\/sourdaw/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
    });

    it('fails closed before copy when the live planning statuses list is empty', async () => {
        const backend = fakeGithub({ projects: [templateProject()], liveStatuses: [] });
        await expect(runSessionBoardCli(['open', 'Empty live statuses'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /live issue planning statuses are empty for jcosta33\/sourdaw/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
    });

    it('pages through live planning statuses for the coverage check', async () => {
        const backend = fakeGithub({ projects: [templateProject()], planningStatusPageSize: 2 });
        await expect(runSessionBoardCli(['open', 'Paged statuses'], depsFor(backend.gh, [], []))).resolves.toBe(0);
        expect(createdBoard(backend, 'Paged statuses').shortDescription).toBe(SESSION_BOARD_MARKER);
        const statusQueries = backend.calls
            .map((args) => parseGraphqlArgs(args).query)
            .filter((query) => query.includes('planningStatuses'));
        expect(statusQueries).toHaveLength(4);
    });

    it('maps gh NOT_FOUND errors to the friendly missing-issue message', async () => {
        const backend = fakeGithub({
            projects: [templateProject()],
            failOn: ({ query, variables }) =>
                query.includes('issue(number:$number)') && variables.number === '999'
                    ? 'GraphQL: Could not resolve to an Issue with the number 999. (repository.issue)'
                    : undefined,
        });
        await expect(
            runSessionBoardCli(['open', 'Missing issue', '--issue', '999'], depsFor(backend.gh, [], []))
        ).rejects.toThrow(/issue #999 does not exist in jcosta33\/sourdaw/);
        expect(copyQueries(backend.calls)).toEqual([]);
    });

    it('maps gh NOT_FOUND errors to the friendly missing-project message', async () => {
        const backend = fakeGithub({
            projects: [boardProject(10)],
            failOn: ({ query, variables }) =>
                query.includes('projectV2(number:$number)') && variables.number === '99'
                    ? 'GraphQL: Could not resolve to a ProjectV2 with the number 99. (user.projectV2)'
                    : undefined,
        });
        await expect(runSessionBoardCli(['retire', '99'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /project #99 was not found among jcosta33's projects/
        );
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('maps gh NOT_FOUND errors to the friendly missing-pull-request message', async () => {
        const board = boardProject(10);
        const backend = fakeGithub({
            projects: [board],
            failOn: ({ query, variables }) =>
                query.includes('pullRequest(number:$number)') && variables.number === '9'
                    ? 'GraphQL: Could not resolve to a PullRequest with the number 9. (repository.pullRequest)'
                    : undefined,
        });
        await expect(runSessionBoardCli(['add-pr', '10', '9'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /pull request #9 does not exist in jcosta33\/sourdaw/
        );
        expect(board.items).toEqual([]);
    });

    it('does not convert an unrelated NOT_FOUND error into a missing issue', async () => {
        const backend = fakeGithub({
            projects: [templateProject()],
            failOn: ({ query }) =>
                query.includes('issue(number:$number)') ? 'NOT_FOUND: upstream gateway' : undefined,
        });
        let message = '';
        try {
            await runSessionBoardCli(['open', 'Unrelated not found', '--issue', '7'], depsFor(backend.gh, [], []));
        } catch (error) {
            message = error instanceof Error ? error.message : String(error);
        }
        expect(message).toBe('NOT_FOUND: upstream gateway');
        expect(message).not.toContain('does not exist');
        expect(copyQueries(backend.calls)).toEqual([]);
    });
});

describe('session-board workflow guard', () => {
    const autoAddSubIssues = { name: 'Auto-add sub-issues to project', enabled: true };
    const autoAddToProject = { name: 'Auto-add to project', enabled: true };

    it('refuses open before copy when the template enables Auto-add sub-issues to project', async () => {
        const template = templateProject({
            workflows: [...DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })), autoAddSubIssues],
        });
        const backend = fakeGithub({ projects: [template] });
        await expect(runSessionBoardCli(['open', 'Guarded template'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /template project #42 has the enabled workflow "Auto-add sub-issues to project"/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses add-issues before any add when the board enables Auto-add sub-issues to project', async () => {
        const board = boardProject(10, {
            workflows: [...DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })), autoAddSubIssues],
        });
        const backend = fakeGithub({ projects: [board], issues: [{ id: 'I_issue_7', number: 7 }] });
        await expect(runSessionBoardCli(['add-issues', '10', '7'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /session board #10 has the enabled workflow "Auto-add sub-issues to project"/
        );
        expect(board.items).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses open before copy when the template enables Auto-add to project', async () => {
        const template = templateProject({
            workflows: [...DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })), autoAddToProject],
        });
        const backend = fakeGithub({ projects: [template] });
        await expect(runSessionBoardCli(['open', 'Guarded template'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /template project #42 has the enabled workflow "Auto-add to project"/
        );
        expect(copyQueries(backend.calls)).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('refuses add-issues before any add when the board enables Auto-add to project', async () => {
        const board = boardProject(10, {
            workflows: [...DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })), autoAddToProject],
        });
        const backend = fakeGithub({ projects: [board], issues: [{ id: 'I_issue_7', number: 7 }] });
        await expect(runSessionBoardCli(['add-issues', '10', '7'], depsFor(backend.gh, [], []))).rejects.toThrow(
            /session board #10 has the enabled workflow "Auto-add to project"/
        );
        expect(board.items).toEqual([]);
        expect(mutationQueries(backend.calls)).toEqual([]);
    });

    it('allows disabled automatic-intake workflows for open and add-issues', async () => {
        const disabled = [
            { name: 'Auto-add sub-issues to project', enabled: false },
            { name: 'Auto-add to project', enabled: false },
        ];
        const template = templateProject({
            workflows: [...DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })), ...disabled],
        });
        const openBackend = fakeGithub({ projects: [template] });
        await expect(runSessionBoardCli(['open', 'Disabled workflow'], depsFor(openBackend.gh, [], []))).resolves.toBe(
            0
        );

        const board = boardProject(10, {
            workflows: [...DEFAULT_WORKFLOWS.map((workflow) => ({ ...workflow })), ...disabled],
        });
        const addBackend = fakeGithub({ projects: [board], issues: [{ id: 'I_issue_7', number: 7 }] });
        await expect(runSessionBoardCli(['add-issues', '10', '7'], depsFor(addBackend.gh, [], []))).resolves.toBe(0);
        expect(board.items).toEqual([expect.objectContaining({ kind: 'issue', contentId: 'I_issue_7', number: 7 })]);
    });

    it('pages through project workflows for the guard', async () => {
        const backend = fakeGithub({ projects: [templateProject()], workflowPageSize: 2 });
        await expect(runSessionBoardCli(['open', 'Paged workflows'], depsFor(backend.gh, [], []))).resolves.toBe(0);
        const workflowQueries = backend.calls
            .map((args) => parseGraphqlArgs(args).query)
            .filter((query) => query.includes('workflows(first:50'));
        expect(workflowQueries).toHaveLength(3);
    });
});
