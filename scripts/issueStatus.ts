import { REQUIRED_REPOSITORY, parseGraphqlResponse } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';

/**
 * The native issue status is the tracker's single workflow state. GitHub's planning-status
 * connection owns the names, categories and ids; this module resolves workflow semantics from the
 * live name AND the live category, and never hardcodes a status id.
 */
export type Gh = (args: string[]) => string;

export type WorkflowStatusName = 'Backlog' | 'Todo' | 'In progress' | 'In review';
export type WorkflowCategoryKey = 'backlog' | 'planned' | 'started';

export type WorkflowStatusDefinition = {
    name: WorkflowStatusName;
    category: WorkflowCategoryKey;
};

export const WORKFLOW_STATUS_DEFINITIONS: readonly WorkflowStatusDefinition[] = [
    { name: 'Backlog', category: 'backlog' },
    { name: 'Todo', category: 'planned' },
    { name: 'In progress', category: 'started' },
    { name: 'In review', category: 'started' },
];

/** The live ids resolved from `repository.planningStatuses`, keyed by the validated workflow name. */
export type WorkflowStatusIds = Record<WorkflowStatusName, string>;

/** The issue's native status, with "unset" kept distinct from an unrecognized status name. */
export type IssueNativeStatus =
    | { kind: 'workflow'; name: WorkflowStatusName; id: string }
    | { kind: 'unset' }
    | { kind: 'unrecognized'; name: string; id: string };

export type IssueNativeState = {
    issueId: string;
    state: 'OPEN' | 'CLOSED';
    status: IssueNativeStatus;
    labels: string[];
    workflowStatusIds: WorkflowStatusIds;
};

export type LiveStatusCategory = { key: string; state: string };
export type LiveStatus = { name: string; category: LiveStatusCategory };

export const ISSUE_STATUS_QUERY =
    'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){' +
    'planningStatuses(first:50){totalCount nodes{id name category{key state}}} ' +
    'issue(number:$number){id state status{id name category{key state}} labels(first:100){totalCount nodes{name}}}}}';

export const SET_ISSUE_STATUS_MUTATION =
    'mutation($issueId:ID!,$statusId:ID!){setIssueStatus(input:{issueId:$issueId,statusId:$statusId}){' +
    'issue{id state status{id name category{key state}}}}}';

export function issueStatusQueryArgs(issue: number): string[] {
    const [owner, name] = REQUIRED_REPOSITORY.split('/');
    if (owner === undefined || name === undefined) {
        fail(`invalid GitHub repository: ${REQUIRED_REPOSITORY}`);
    }
    return [
        'api',
        'graphql',
        '-f',
        `query=${ISSUE_STATUS_QUERY}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${issue}`,
    ];
}

export function setIssueStatusArgs(issueId: string, statusId: string): string[] {
    return [
        'api',
        'graphql',
        '-f',
        `query=${SET_ISSUE_STATUS_MUTATION}`,
        '-F',
        `issueId=${issueId}`,
        '-F',
        `statusId=${statusId}`,
    ];
}

function record(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail(`${label} returned malformed data`);
    }
    return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        return fail(`${label} returned malformed data`);
    }
    return value;
}

function parseCategory(value: unknown, label: string): LiveStatusCategory {
    const category = record(value, label);
    return { key: nonEmptyString(category.key, label), state: nonEmptyString(category.state, label) };
}

function completeNodes(value: unknown, label: string, pageSize: number): unknown[] {
    const connection = record(value, label);
    const nodes = connection.nodes;
    const totalCount = connection.totalCount;
    if (!Array.isArray(nodes) || typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount)) {
        return fail(`${label} returned malformed data`);
    }
    if (totalCount !== nodes.length) {
        return fail(`${label} connection is incomplete: totalCount ${totalCount} does not match ${nodes.length} nodes`);
    }
    if (nodes.length > pageSize) {
        return fail(`${label} returned ${nodes.length} entries but one page reads only ${pageSize}`);
    }
    return nodes;
}

type PlanningStatuses = { workflowStatusIds: WorkflowStatusIds };

function parsePlanningStatuses(value: unknown): PlanningStatuses {
    const label = 'planning statuses';
    const nodes = completeNodes(value, label, 50).map((node) => {
        const status = record(node, label);
        return {
            id: nonEmptyString(status.id, label),
            name: nonEmptyString(status.name, label),
            category: parseCategory(status.category, label),
        };
    });
    const names = new Set<string>();
    for (const status of nodes) {
        if (names.has(status.name)) {
            fail(`${label} returned duplicate name "${status.name}"`);
        }
        names.add(status.name);
    }
    const workflowStatusIds = {} as WorkflowStatusIds;
    for (const definition of WORKFLOW_STATUS_DEFINITIONS) {
        const matches = nodes.filter((status) => status.name === definition.name);
        if (matches.length !== 1) {
            fail(`${label} must contain exactly one "${definition.name}" status, found ${matches.length}`);
        }
        const status = matches[0];
        if (status === undefined) {
            return fail(`${label} must contain exactly one "${definition.name}" status, found 0`);
        }
        if (status.category.key !== definition.category) {
            fail(
                `${label} "${definition.name}" has category "${status.category.key}", expected "${definition.category}"`
            );
        }
        if (status.category.state !== 'OPEN') {
            fail(`${label} "${definition.name}" has category state "${status.category.state}", expected "OPEN"`);
        }
        workflowStatusIds[definition.name] = status.id;
    }
    return { workflowStatusIds };
}

function workflowDefinition(name: string): WorkflowStatusDefinition | undefined {
    return WORKFLOW_STATUS_DEFINITIONS.find((definition) => definition.name === name);
}

/**
 * Maps a live (name, category) status pair to its workflow status. An unknown name and a recognized
 * name carrying any other category both throw: only the live name AND the live category agree on a
 * workflow state.
 */
export function classifyWorkflowStatus(status: LiveStatus): WorkflowStatusName {
    const definition = workflowDefinition(status.name);
    if (definition === undefined) {
        return fail(`unrecognized issue status "${status.name}"`);
    }
    if (status.category.state !== 'OPEN' || status.category.key !== definition.category) {
        fail(
            `issue status "${status.name}" carries category ${status.category.state}/${status.category.key}, ` +
                `expected OPEN/${definition.category}`
        );
    }
    return definition.name;
}

function parseIssueStatus(value: unknown, label: string): IssueNativeStatus {
    if (value === null) {
        return { kind: 'unset' };
    }
    const status = record(value, label);
    const id = nonEmptyString(status.id, label);
    const name = nonEmptyString(status.name, label);
    const category = parseCategory(status.category, label);
    if (workflowDefinition(name) === undefined) {
        return { kind: 'unrecognized', name, id };
    }
    return { kind: 'workflow', name: classifyWorkflowStatus({ name, category }), id };
}

function parseIssueStatusResponse(response: unknown, issue: number): IssueNativeState {
    const label = `issue #${issue} native status`;
    const root = record(response, label);
    const data = record(root.data, label);
    const repository = record(data.repository, label);
    const { workflowStatusIds } = parsePlanningStatuses(repository.planningStatuses);
    const issueRow = record(repository.issue, label);
    const issueId = nonEmptyString(issueRow.id, label);
    const state = issueRow.state;
    if (state !== 'OPEN' && state !== 'CLOSED') {
        return fail(`${label} returned malformed data`);
    }
    const labels = completeNodes(issueRow.labels, `${label} labels`, 100).map((node) => {
        const labelRow = record(node, `${label} labels`);
        return nonEmptyString(labelRow.name, `${label} labels`);
    });
    const status = parseIssueStatus(issueRow.status, label);
    if (status.kind === 'workflow') {
        if (status.id !== workflowStatusIds[status.name]) {
            fail(`${label} status id does not match the live planning status for "${status.name}"`);
        }
    }
    return { issueId, state, status, labels, workflowStatusIds };
}

export function readIssueNativeState(issue: number, gh: Gh): IssueNativeState {
    const label = `issue #${issue} native status`;
    const response = parseGraphqlResponse<unknown>(gh(issueStatusQueryArgs(issue)), label);
    return parseIssueStatusResponse(response, issue);
}

export function assertClaimableNativeState(issue: number, state: IssueNativeState): void {
    if (state.state !== 'OPEN') {
        fail(`issue #${issue} is closed; reopen it or choose open work before claiming`);
    }
    if (state.status.kind === 'workflow' && state.status.name === 'Todo') {
        return;
    }
    if (state.status.kind === 'unset') {
        fail(`issue #${issue} has no native status; only Todo can be claimed`);
    }
    if (state.status.kind === 'unrecognized') {
        fail(
            `issue #${issue} native status "${state.status.name}" is not a recognized workflow status; ` +
                'only Todo can be claimed'
        );
    }
    fail(`issue #${issue} native status is "${state.status.name}"; only Todo can be claimed`);
}

/**
 * Sets the issue's native status to a validated live destination id. The issue is selected by the
 * id read earlier, and the returned payload must describe that same open issue in the destination
 * status, so a payload for any other issue or status is refused.
 */
export function setIssueStatus(gh: Gh, state: IssueNativeState, destination: WorkflowStatusName): IssueNativeState {
    if (state.state !== 'OPEN') {
        fail(`issue ${state.issueId} is not open; refusing to change its native status`);
    }
    const definition = WORKFLOW_STATUS_DEFINITIONS.find((candidate) => candidate.name === destination);
    if (definition === undefined) {
        fail(`unrecognized destination native status "${String(destination)}"`);
    }
    const statusId = state.workflowStatusIds[definition.name];
    if (typeof statusId !== 'string' || statusId.length === 0) {
        fail(`no live planning status id for "${definition.name}"`);
    }
    const label = `issue ${state.issueId} native status update`;
    const response = parseGraphqlResponse<unknown>(gh(setIssueStatusArgs(state.issueId, statusId)), label);
    const root = record(response, label);
    const data = record(root.data, label);
    const mutation = record(data.setIssueStatus, label);
    const issue = record(mutation.issue, label);
    if (issue.id !== state.issueId) {
        fail(`${label} returned issue id ${String(issue.id)}; expected ${state.issueId}`);
    }
    if (issue.state !== 'OPEN') {
        fail(`${label} returned issue state ${String(issue.state)}; expected OPEN`);
    }
    const status = record(issue.status, label);
    if (status.id !== statusId) {
        fail(`${label} returned status id ${String(status.id)}; expected ${statusId}`);
    }
    if (status.name !== definition.name) {
        fail(`${label} returned status name ${String(status.name)}; expected ${definition.name}`);
    }
    const category = parseCategory(status.category, label);
    if (category.key !== definition.category || category.state !== 'OPEN') {
        fail(
            `${label} returned status category ${category.state}/${category.key}; ` +
                `expected OPEN/${definition.category}`
        );
    }
    return { ...state, status: { kind: 'workflow', name: definition.name, id: statusId } };
}
