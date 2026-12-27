import { REQUIRED_REPOSITORY, parseGraphqlResponse } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';

export type Gh = (args: string[]) => string;

const [repositoryOwner, repositoryName] = REQUIRED_REPOSITORY.split('/');
if (repositoryOwner === undefined || repositoryName === undefined) {
    fail(`invalid GitHub repository: ${REQUIRED_REPOSITORY}`);
}

export const SESSION_BOARD_OWNER = repositoryOwner;
export const SESSION_BOARD_REPOSITORY = REQUIRED_REPOSITORY;
export const SESSION_BOARD_TEMPLATE_TITLE = 'Sourdaw session template';
export const SESSION_BOARD_MARKER_PREFIX = 'Sourdaw session board';
export const SESSION_BOARD_MARKER = "Sourdaw session board: one orchestrator session's view of its work.";

export function isSessionBoard(shortDescription: string | null | undefined): boolean {
    return typeof shortDescription === 'string' && shortDescription.startsWith(SESSION_BOARD_MARKER_PREFIX);
}

type GraphqlVariable = string | number | boolean;
type GraphqlVariables = Record<string, GraphqlVariable>;

const PROJECT_FIELDS = 'id number title url shortDescription closed';
const OWNER_PROJECTS_QUERY = `query($cursor:String){user(login:"${SESSION_BOARD_OWNER}"){id projectsV2(first:100,after:$cursor){nodes{${PROJECT_FIELDS}} pageInfo{hasNextPage endCursor}}}}`;
const PROJECT_QUERY = `query($number:Int!){user(login:"${SESSION_BOARD_OWNER}"){projectV2(number:$number){${PROJECT_FIELDS}}}}`;
const PROJECT_REPOSITORIES_QUERY = `query($number:Int!,$cursor:String){user(login:"${SESSION_BOARD_OWNER}"){projectV2(number:$number){repositories(first:100,after:$cursor){nodes{nameWithOwner} pageInfo{hasNextPage endCursor}}}}}`;
const REPOSITORY_QUERY = `query{repository(owner:"${SESSION_BOARD_OWNER}",name:"${repositoryName}"){id}}`;
const ISSUE_QUERY = `query($number:Int!){repository(owner:"${SESSION_BOARD_OWNER}",name:"${repositoryName}"){issue(number:$number){id status{name}}}}`;
const PULL_REQUEST_QUERY = `query($number:Int!){repository(owner:"${SESSION_BOARD_OWNER}",name:"${repositoryName}"){pullRequest(number:$number){id}}}`;
const PLANNING_STATUSES_QUERY = `query($cursor:String){repository(owner:"${SESSION_BOARD_OWNER}",name:"${repositoryName}"){planningStatuses(first:50,after:$cursor){nodes{name} pageInfo{hasNextPage endCursor}}}}`;
const PROJECT_STATUS_FIELDS_QUERY = `query($number:Int!,$cursor:String){user(login:"${SESSION_BOARD_OWNER}"){projectV2(number:$number){fields(first:60,after:$cursor){nodes{... on ProjectV2SingleSelectField{name options{name}}} pageInfo{hasNextPage endCursor}}}}}`;
const PROJECT_WORKFLOWS_QUERY = `query($number:Int!,$cursor:String){user(login:"${SESSION_BOARD_OWNER}"){projectV2(number:$number){workflows(first:50,after:$cursor){nodes{name enabled} pageInfo{hasNextPage endCursor}}}}}`;
const COPY_PROJECT_MUTATION = `mutation($templateId:ID!,$ownerId:ID!,$title:String!,$includeDraftIssues:Boolean!){copyProjectV2(input:{projectId:$templateId,ownerId:$ownerId,title:$title,includeDraftIssues:$includeDraftIssues}){projectV2{id number url title}}}`;
const SET_DESCRIPTION_MUTATION = `mutation($projectId:ID!,$shortDescription:String!){updateProjectV2(input:{projectId:$projectId,shortDescription:$shortDescription}){projectV2{id number shortDescription url}}}`;
const LINK_REPOSITORY_MUTATION = `mutation($projectId:ID!,$repositoryId:ID!){linkProjectV2ToRepository(input:{projectId:$projectId,repositoryId:$repositoryId}){repository{id nameWithOwner}}}`;
const ADD_DRAFT_MUTATION = `mutation($projectId:ID!,$title:String!,$body:String!){addProjectV2DraftIssue(input:{projectId:$projectId,title:$title,body:$body}){projectItem{id}}}`;
const ADD_ITEM_MUTATION = `mutation($projectId:ID!,$contentId:ID!){addProjectV2ItemById(input:{projectId:$projectId,contentId:$contentId}){item{id}}}`;
const CLOSE_PROJECT_MUTATION = `mutation($projectId:ID!){updateProjectV2(input:{projectId:$projectId,closed:true}){projectV2{id number closed url}}}`;

const PROJECT_NOT_FOUND_PATTERN = /could not resolve to a ProjectV2\b/i;
const ISSUE_NOT_FOUND_PATTERN = /could not resolve to an Issue\b/i;
const PULL_REQUEST_NOT_FOUND_PATTERN = /could not resolve to a PullRequest\b/i;

function notFoundError(error: unknown, pattern: RegExp): boolean {
    return error instanceof Error && pattern.test(error.message);
}

/** gh reads a raw string variable with `-f` and a JSON-typed one (number, boolean) with `-F`. */
function graphqlArgs(query: string, variables: GraphqlVariables): string[] {
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [name, value] of Object.entries(variables)) {
        const flag = typeof value === 'string' ? '-f' : '-F';
        args.push(flag, `${name}=${String(value)}`);
    }
    return args;
}

export type SessionBoardProject = {
    id: string;
    number: number;
    title: string;
    url: string;
    shortDescription: string | null;
    closed: boolean;
};

function record(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail(`${label} returned malformed data`);
    }
    return value as Record<string, unknown>;
}

function stringField(value: Record<string, unknown>, key: string, label: string): string {
    const field = value[key];
    if (typeof field !== 'string' || field.length === 0) {
        return fail(`${label} returned malformed data`);
    }
    return field;
}

function booleanField(value: Record<string, unknown>, key: string, label: string): boolean {
    const field = value[key];
    if (typeof field !== 'boolean') {
        return fail(`${label} returned malformed data`);
    }
    return field;
}

function positiveNumberField(value: Record<string, unknown>, key: string, label: string): number {
    const field = value[key];
    if (typeof field !== 'number' || !Number.isSafeInteger(field) || field <= 0) {
        return fail(`${label} returned malformed data`);
    }
    return field;
}

function nullableStringField(value: Record<string, unknown>, key: string, label: string): string | null {
    const field = value[key];
    if (field !== null && typeof field !== 'string') {
        return fail(`${label} returned malformed data`);
    }
    return field;
}

function parseProject(value: unknown, label: string): SessionBoardProject {
    const project = record(value, label);
    return {
        id: stringField(project, 'id', label),
        number: positiveNumberField(project, 'number', label),
        title: stringField(project, 'title', label),
        url: stringField(project, 'url', label),
        shortDescription: nullableStringField(project, 'shortDescription', label),
        closed: booleanField(project, 'closed', label),
    };
}

function graphqlData(text: string, label: string): Record<string, unknown> {
    return record(record(parseGraphqlResponse<unknown>(text, label), label).data, label);
}

function projectNodes(connection: Record<string, unknown>, label: string): unknown[] {
    const nodes = connection.nodes;
    if (!Array.isArray(nodes)) {
        return fail(`${label} returned malformed data`);
    }
    return nodes;
}

function projectPageInfo(
    connection: Record<string, unknown>,
    label: string
): { hasNextPage: boolean; endCursor: string | null } {
    const pageInfo = record(connection.pageInfo, label);
    return {
        hasNextPage: booleanField(pageInfo, 'hasNextPage', label),
        endCursor: nullableStringField(pageInfo, 'endCursor', label),
    };
}

const MAX_PAGES = 100;

export function readOwnerProjects(gh: Gh): { ownerId: string; projects: SessionBoardProject[] } {
    const label = `${SESSION_BOARD_OWNER} projects`;
    const projects: SessionBoardProject[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const variables: GraphqlVariables = cursor === undefined ? {} : { cursor };
        const data = graphqlData(gh(graphqlArgs(OWNER_PROJECTS_QUERY, variables)), label);
        const user = record(data.user, label);
        const ownerId = stringField(user, 'id', label);
        const connection = record(user.projectsV2, label);
        for (const node of projectNodes(connection, label)) {
            projects.push(parseProject(node, label));
        }
        const pageInfo = projectPageInfo(connection, label);
        if (!pageInfo.hasNextPage) {
            return { ownerId, projects };
        }
        if (pageInfo.endCursor === null || pageInfo.endCursor.length === 0) {
            return fail(`${label} returned malformed data`);
        }
        cursor = pageInfo.endCursor;
    }
    return fail(`${label} spans more than ${MAX_PAGES} pages; refusing an incomplete list`);
}

export function readProject(gh: Gh, number: number): SessionBoardProject | undefined {
    const label = `project #${number}`;
    let text: string;
    try {
        text = gh(graphqlArgs(PROJECT_QUERY, { number }));
    } catch (error) {
        if (notFoundError(error, PROJECT_NOT_FOUND_PATTERN)) {
            return undefined;
        }
        throw error;
    }
    const data = graphqlData(text, label);
    const user = record(data.user, label);
    if (user.projectV2 === null) {
        return undefined;
    }
    return parseProject(user.projectV2, label);
}

export function readProjectRepositories(gh: Gh, number: number): string[] {
    const label = `project #${number} repositories`;
    const names: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const variables: GraphqlVariables = cursor === undefined ? { number } : { number, cursor };
        const data = graphqlData(gh(graphqlArgs(PROJECT_REPOSITORIES_QUERY, variables)), label);
        const user = record(data.user, label);
        const project = record(user.projectV2, label);
        const connection = record(project.repositories, label);
        for (const node of projectNodes(connection, label)) {
            names.push(stringField(record(node, label), 'nameWithOwner', label));
        }
        const pageInfo = projectPageInfo(connection, label);
        if (!pageInfo.hasNextPage) {
            return names;
        }
        if (pageInfo.endCursor === null || pageInfo.endCursor.length === 0) {
            return fail(`${label} returned malformed data`);
        }
        cursor = pageInfo.endCursor;
    }
    return fail(`${label} spans more than ${MAX_PAGES} pages; refusing an incomplete list`);
}

export function readLivePlanningStatusNames(gh: Gh): string[] {
    const label = 'live issue planning statuses';
    const names: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const variables: GraphqlVariables = cursor === undefined ? {} : { cursor };
        const data = graphqlData(gh(graphqlArgs(PLANNING_STATUSES_QUERY, variables)), label);
        const repository = record(data.repository, label);
        if (repository.planningStatuses === null) {
            fail(`${label} are unavailable for ${SESSION_BOARD_REPOSITORY}; refusing`);
        }
        const connection = record(repository.planningStatuses, label);
        for (const node of projectNodes(connection, label)) {
            names.push(stringField(record(node, label), 'name', label));
        }
        const pageInfo = projectPageInfo(connection, label);
        if (!pageInfo.hasNextPage) {
            if (names.length === 0) {
                return fail(`${label} are empty for ${SESSION_BOARD_REPOSITORY}; refusing`);
            }
            return names;
        }
        if (pageInfo.endCursor === null || pageInfo.endCursor.length === 0) {
            return fail(`${label} returned malformed data`);
        }
        cursor = pageInfo.endCursor;
    }
    return fail(`${label} spans more than ${MAX_PAGES} pages; refusing an incomplete list`);
}

export function readProjectStatusOptions(gh: Gh, projectNumber: number): string[] {
    const label = `project #${projectNumber} Status options`;
    let statusOptions: string[] | undefined;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const variables: GraphqlVariables =
            cursor === undefined ? { number: projectNumber } : { number: projectNumber, cursor };
        const data = graphqlData(gh(graphqlArgs(PROJECT_STATUS_FIELDS_QUERY, variables)), label);
        const user = record(data.user, label);
        const project = record(user.projectV2, label);
        const connection = record(project.fields, label);
        for (const node of projectNodes(connection, label)) {
            const field = record(node, label);
            if (field.name !== 'Status') {
                continue;
            }
            if (statusOptions !== undefined) {
                fail(`${label}: project #${projectNumber} has more than one Status field`);
            }
            const options = field.options;
            if (!Array.isArray(options)) {
                fail(`${label} returned malformed data`);
            }
            statusOptions = options.map((option) => stringField(record(option, label), 'name', label));
        }
        const pageInfo = projectPageInfo(connection, label);
        if (!pageInfo.hasNextPage) {
            if (statusOptions === undefined) {
                return fail(`project #${projectNumber} has no single-select Status field`);
            }
            return statusOptions;
        }
        if (pageInfo.endCursor === null || pageInfo.endCursor.length === 0) {
            return fail(`${label} returned malformed data`);
        }
        cursor = pageInfo.endCursor;
    }
    return fail(`${label} spans more than ${MAX_PAGES} pages; refusing an incomplete list`);
}

export type SessionBoardWorkflow = { name: string; enabled: boolean };

export function readProjectWorkflows(gh: Gh, projectNumber: number): SessionBoardWorkflow[] {
    const label = `project #${projectNumber} workflows`;
    const workflows: SessionBoardWorkflow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const variables: GraphqlVariables =
            cursor === undefined ? { number: projectNumber } : { number: projectNumber, cursor };
        const data = graphqlData(gh(graphqlArgs(PROJECT_WORKFLOWS_QUERY, variables)), label);
        const user = record(data.user, label);
        const project = record(user.projectV2, label);
        const connection = record(project.workflows, label);
        for (const node of projectNodes(connection, label)) {
            const workflow = record(node, label);
            workflows.push({
                name: stringField(workflow, 'name', label),
                enabled: booleanField(workflow, 'enabled', label),
            });
        }
        const pageInfo = projectPageInfo(connection, label);
        if (!pageInfo.hasNextPage) {
            return workflows;
        }
        if (pageInfo.endCursor === null || pageInfo.endCursor.length === 0) {
            return fail(`${label} returned malformed data`);
        }
        cursor = pageInfo.endCursor;
    }
    return fail(`${label} spans more than ${MAX_PAGES} pages; refusing an incomplete list`);
}

export function readRepositoryId(gh: Gh): string {
    const label = 'repository';
    const data = graphqlData(gh(graphqlArgs(REPOSITORY_QUERY, {})), label);
    return stringField(record(data.repository, label), 'id', label);
}

export type SessionBoardIssue = { id: string; statusName: string | null };

function readIssue(gh: Gh, number: number): SessionBoardIssue | undefined {
    const label = `issue #${number}`;
    let text: string;
    try {
        text = gh(graphqlArgs(ISSUE_QUERY, { number }));
    } catch (error) {
        if (notFoundError(error, ISSUE_NOT_FOUND_PATTERN)) {
            return undefined;
        }
        throw error;
    }
    const data = graphqlData(text, label);
    const repository = record(data.repository, label);
    if (repository.issue === null) {
        return undefined;
    }
    const issue = record(repository.issue, label);
    const status = issue.status;
    return {
        id: stringField(issue, 'id', label),
        statusName: status === null ? null : stringField(record(status, label), 'name', label),
    };
}

export function requireIssue(gh: Gh, number: number): SessionBoardIssue {
    const issue = readIssue(gh, number);
    if (issue === undefined) {
        return fail(`issue #${number} does not exist in ${SESSION_BOARD_REPOSITORY}`);
    }
    return issue;
}

function readPullRequestNodeId(gh: Gh, number: number): string | undefined {
    const label = `pull request #${number}`;
    let text: string;
    try {
        text = gh(graphqlArgs(PULL_REQUEST_QUERY, { number }));
    } catch (error) {
        if (notFoundError(error, PULL_REQUEST_NOT_FOUND_PATTERN)) {
            return undefined;
        }
        throw error;
    }
    const data = graphqlData(text, label);
    const repository = record(data.repository, label);
    if (repository.pullRequest === null) {
        return undefined;
    }
    return stringField(record(repository.pullRequest, label), 'id', label);
}

export function requirePullRequestNodeId(gh: Gh, number: number): string {
    const id = readPullRequestNodeId(gh, number);
    if (id === undefined) {
        return fail(`pull request #${number} does not exist in ${SESSION_BOARD_REPOSITORY}`);
    }
    return id;
}

export function requireSessionBoard(gh: Gh, number: number): SessionBoardProject {
    const project = readProject(gh, number);
    if (project === undefined) {
        return fail(`project #${number} was not found among ${SESSION_BOARD_OWNER}'s projects`);
    }
    if (!isSessionBoard(project.shortDescription)) {
        return fail(`project #${number} is not a Sourdaw session board; refusing to change it`);
    }
    return project;
}

export function requireOpenSessionBoard(gh: Gh, number: number): SessionBoardProject {
    const board = requireSessionBoard(gh, number);
    if (board.closed) {
        return fail(`session board #${number} is closed`);
    }
    return board;
}

export function resolveTemplateProject(projects: readonly SessionBoardProject[]): SessionBoardProject {
    const matches = projects.filter((project) => project.title === SESSION_BOARD_TEMPLATE_TITLE);
    if (matches.length === 0) {
        return fail(
            `no user-level project of ${SESSION_BOARD_OWNER} is titled exactly "${SESSION_BOARD_TEMPLATE_TITLE}"`
        );
    }
    if (matches.length > 1) {
        return fail(
            `${matches.length} user-level projects are titled "${SESSION_BOARD_TEMPLATE_TITLE}"; ` +
                'refusing to choose a template'
        );
    }
    const template = matches[0];
    if (template === undefined) {
        return fail(`no project is titled "${SESSION_BOARD_TEMPLATE_TITLE}"`);
    }
    if (template.closed) {
        return fail(`template project #${template.number} is closed`);
    }
    return template;
}

export function copyProject(
    gh: Gh,
    templateId: string,
    ownerId: string,
    title: string
): { id: string; number: number; url: string } {
    const label = 'copy session board template';
    const data = graphqlData(
        gh(
            graphqlArgs(COPY_PROJECT_MUTATION, {
                templateId,
                ownerId,
                title,
                includeDraftIssues: false,
            })
        ),
        label
    );
    const project = record(record(data.copyProjectV2, label).projectV2, label);
    return {
        id: stringField(project, 'id', label),
        number: positiveNumberField(project, 'number', label),
        url: stringField(project, 'url', label),
    };
}

export function setSessionBoardMarker(gh: Gh, projectId: string): void {
    const label = 'session board description';
    const data = graphqlData(
        gh(graphqlArgs(SET_DESCRIPTION_MUTATION, { projectId, shortDescription: SESSION_BOARD_MARKER })),
        label
    );
    const project = record(record(data.updateProjectV2, label).projectV2, label);
    if (project.id !== projectId || project.shortDescription !== SESSION_BOARD_MARKER) {
        fail(`${label} was not confirmed; the session board marker may not be set`);
    }
}

export function linkRepository(gh: Gh, projectId: string, repositoryId: string): void {
    const label = 'link session board repository';
    const data = graphqlData(gh(graphqlArgs(LINK_REPOSITORY_MUTATION, { projectId, repositoryId })), label);
    const repository = record(record(data.linkProjectV2ToRepository, label).repository, label);
    if (stringField(repository, 'nameWithOwner', label) !== SESSION_BOARD_REPOSITORY) {
        fail(`${label} was not confirmed`);
    }
}

export function addDraft(gh: Gh, projectId: string, title: string, body: string): string {
    const label = `draft "${title}"`;
    const data = graphqlData(gh(graphqlArgs(ADD_DRAFT_MUTATION, { projectId, title, body })), label);
    return stringField(record(record(data.addProjectV2DraftIssue, label).projectItem, label), 'id', label);
}

export function addItem(gh: Gh, projectId: string, contentId: string, label: string): string {
    const data = graphqlData(gh(graphqlArgs(ADD_ITEM_MUTATION, { projectId, contentId })), label);
    return stringField(record(record(data.addProjectV2ItemById, label).item, label), 'id', label);
}

export function closeProject(gh: Gh, projectId: string, label: string): void {
    const data = graphqlData(gh(graphqlArgs(CLOSE_PROJECT_MUTATION, { projectId })), label);
    const project = record(record(data.updateProjectV2, label).projectV2, label);
    if (project.id !== projectId || project.closed !== true) {
        fail(`${label} was not confirmed`);
    }
}
