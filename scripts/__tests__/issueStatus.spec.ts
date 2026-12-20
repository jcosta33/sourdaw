import { describe, expect, it } from 'vitest';

import {
    ISSUE_STATUS_QUERY,
    SET_ISSUE_STATUS_MUTATION,
    WORKFLOW_STATUS_DEFINITIONS,
    assertClaimableNativeState,
    classifyWorkflowStatus,
    issueStatusQueryArgs,
    readIssueNativeState,
    setIssueStatus,
    setIssueStatusArgs,
    type Gh,
    type IssueNativeState,
    type IssueNativeStatus,
} from '../issueStatus.ts';

type StatusRow = { id: string; name: string; category: { key: string; state: string } };

const ISSUE = 4342;
const ISSUE_ID = 'I_kwDO_native_issue';

const LIVE_STATUSES: StatusRow[] = [
    { id: 'live_status_backlog', name: 'Backlog', category: { key: 'backlog', state: 'OPEN' } },
    { id: 'live_status_todo', name: 'Todo', category: { key: 'planned', state: 'OPEN' } },
    { id: 'live_status_in_progress', name: 'In progress', category: { key: 'started', state: 'OPEN' } },
    { id: 'live_status_in_review', name: 'In review', category: { key: 'started', state: 'OPEN' } },
    { id: 'live_status_done', name: 'Done', category: { key: 'completed', state: 'CLOSED' } },
];

function statusNamed(name: string): StatusRow | null {
    return LIVE_STATUSES.find((status) => status.name === name) ?? null;
}

function workflowStatus(name: Extract<IssueNativeStatus, { kind: 'workflow' }>['name']): IssueNativeStatus {
    const row = statusNamed(name);
    if (row === null) {
        throw new Error(`missing fixture status ${name}`);
    }
    return { kind: 'workflow', name, id: row.id };
}

function connection(nodes: unknown[], totalCount: number = nodes.length): unknown {
    return { totalCount, nodes };
}

function responseWith(
    options: {
        planningNodes?: unknown[];
        planningTotalCount?: number;
        planningConnection?: unknown;
        labels?: string[];
        labelTotalCount?: number;
        labelsConnection?: unknown;
        issue?: Record<string, unknown>;
    } = {}
): string {
    const planning =
        options.planningConnection ?? connection(options.planningNodes ?? LIVE_STATUSES, options.planningTotalCount);
    const labelNodes = (options.labels ?? ['bug', 'enhancement']).map((name) => ({ name }));
    const labels = options.labelsConnection ?? connection(labelNodes, options.labelTotalCount);
    const issue = {
        id: ISSUE_ID,
        state: 'OPEN',
        status: statusNamed('Todo'),
        ...options.issue,
        labels,
    };
    return JSON.stringify({ data: { repository: { planningStatuses: planning, issue } } });
}

function ghReturning(...outputs: string[]): { gh: Gh; calls: string[][] } {
    const calls: string[][] = [];
    const gh: Gh = (args) => {
        calls.push(args);
        const output = outputs[Math.min(calls.length - 1, outputs.length - 1)];
        if (output === undefined) {
            throw new Error('unexpected gh call');
        }
        return output;
    };
    return { gh, calls };
}

function readValid(): IssueNativeState {
    const { gh } = ghReturning(responseWith());
    return readIssueNativeState(ISSUE, gh);
}

function mutationResponse(overrides: { id?: unknown; state?: unknown; status?: unknown } = {}): string {
    return JSON.stringify({
        data: {
            setIssueStatus: {
                issue: {
                    id: overrides.id ?? ISSUE_ID,
                    state: overrides.state ?? 'OPEN',
                    status: overrides.status === undefined ? statusNamed('In progress') : overrides.status,
                },
            },
        },
    });
}

describe('native issue status read', () => {
    it('resolves the issue, the recognized native status and the live workflow status ids', () => {
        const { gh, calls } = ghReturning(responseWith());

        const state = readIssueNativeState(ISSUE, gh);

        expect(state).toEqual({
            issueId: ISSUE_ID,
            state: 'OPEN',
            status: { kind: 'workflow', name: 'Todo', id: 'live_status_todo' },
            labels: ['bug', 'enhancement'],
            workflowStatusIds: {
                Backlog: 'live_status_backlog',
                Todo: 'live_status_todo',
                'In progress': 'live_status_in_progress',
                'In review': 'live_status_in_review',
            },
        });
        expect(calls).toEqual([issueStatusQueryArgs(ISSUE)]);
        expect(calls[0]).toEqual([
            'api',
            'graphql',
            '-f',
            `query=${ISSUE_STATUS_QUERY}`,
            '-f',
            'owner=jcosta33',
            '-f',
            'name=sourdaw',
            '-F',
            `number=${ISSUE}`,
        ]);
        expect(ISSUE_STATUS_QUERY).toContain('planningStatuses(first:50)');
        expect(ISSUE_STATUS_QUERY).toContain('labels(first:100)');
        expect(ISSUE_STATUS_QUERY).toContain('status{id name category{key state}}');
        expect(calls[0]?.join(' ')).not.toContain('live_status_todo');
    });

    it('classifies an issue with no native status as unset and refuses a claim', () => {
        const { gh } = ghReturning(responseWith({ issue: { status: null } }));

        const state = readIssueNativeState(ISSUE, gh);

        expect(state.status).toEqual({ kind: 'unset' });
        expect(() => assertClaimableNativeState(ISSUE, state)).toThrow(
            'issue #4342 has no native status; only Todo can be claimed'
        );
    });

    it('keeps an unknown status name such as Draft distinct from unset and not claimable', () => {
        const draft = { id: 'draft_id', name: 'Draft', category: { key: 'draft', state: 'OPEN' } };
        const { gh } = ghReturning(responseWith({ issue: { status: draft } }));

        const state = readIssueNativeState(ISSUE, gh);

        expect(state.status).toEqual({ kind: 'unrecognized', name: 'Draft', id: 'draft_id' });
        expect(state.status).not.toEqual({ kind: 'unset' });
        expect(() => assertClaimableNativeState(ISSUE, state)).toThrow(
            'issue #4342 native status "Draft" is not a recognized workflow status; only Todo can be claimed'
        );
    });

    it('refuses a recognized status name carrying the wrong live category', () => {
        const wrong = statusNamed('Todo');
        const { gh } = ghReturning(
            responseWith({
                issue: { status: { ...wrong, category: { key: 'started', state: 'OPEN' } } },
            })
        );

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow(
            'issue status "Todo" carries category OPEN/started, expected OPEN/planned'
        );
    });

    it('refuses a recognized status name carrying a non-open category on the issue', () => {
        const wrong = statusNamed('In progress');
        const { gh } = ghReturning(
            responseWith({
                issue: { status: { ...wrong, category: { key: 'started', state: 'CLOSED' } } },
            })
        );

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow(/expected OPEN\/started/);
    });

    it('refuses a planning status whose name is missing', () => {
        const { gh } = ghReturning(
            responseWith({ planningNodes: LIVE_STATUSES.filter((status) => status.name !== 'Todo') })
        );

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow(
            'planning statuses must contain exactly one "Todo" status, found 0'
        );
    });

    it('refuses duplicate planning status names', () => {
        const todo = statusNamed('Todo');
        const { gh } = ghReturning(responseWith({ planningNodes: [...LIVE_STATUSES, { ...todo, id: 'other_todo' }] }));

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow('planning statuses returned duplicate name "Todo"');
    });

    it('refuses a planning status whose live category key differs from the fixed workflow table', () => {
        const nodes = LIVE_STATUSES.map((status) =>
            status.name === 'Todo' ? { ...status, category: { key: 'started', state: 'OPEN' } } : status
        );
        const { gh } = ghReturning(responseWith({ planningNodes: nodes }));

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow(
            'planning statuses "Todo" has category "started", expected "planned"'
        );
    });

    it('refuses a planning status whose live category state is not OPEN', () => {
        const nodes = LIVE_STATUSES.map((status) =>
            status.name === 'In review' ? { ...status, category: { key: 'started', state: 'CLOSED' } } : status
        );
        const { gh } = ghReturning(responseWith({ planningNodes: nodes }));

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow(
            'planning statuses "In review" has category state "CLOSED", expected "OPEN"'
        );
    });

    it('refuses incomplete or malformed planning status connections', () => {
        const incomplete = ghReturning(
            responseWith({ planningNodes: LIVE_STATUSES, planningTotalCount: LIVE_STATUSES.length - 1 })
        );
        expect(() => readIssueNativeState(ISSUE, incomplete.gh)).toThrow(/connection is incomplete/);

        const notAnArray = ghReturning(responseWith({ planningConnection: { totalCount: 1, nodes: 'nope' } }));
        expect(() => readIssueNativeState(ISSUE, notAnArray.gh)).toThrow('planning statuses returned malformed data');

        const malformedNode = ghReturning(
            responseWith({
                planningNodes: [...LIVE_STATUSES, { id: '', name: 'Other', category: { key: 'x', state: 'OPEN' } }],
            })
        );
        expect(() => readIssueNativeState(ISSUE, malformedNode.gh)).toThrow(
            'planning statuses returned malformed data'
        );
    });

    it('refuses more planning statuses than the bounded first page and malformed issue labels', () => {
        const tooMany = Array.from({ length: 51 }, (_, index) => {
            if (index === 0) {
                return { id: `status_${index}`, name: 'Backlog', category: { key: 'backlog', state: 'OPEN' } };
            }
            if (index === 1) {
                return { id: `status_${index}`, name: 'Todo', category: { key: 'planned', state: 'OPEN' } };
            }
            if (index === 2) {
                return { id: `status_${index}`, name: 'In progress', category: { key: 'started', state: 'OPEN' } };
            }
            if (index === 3) {
                return { id: `status_${index}`, name: 'In review', category: { key: 'started', state: 'OPEN' } };
            }
            return { id: `status_${index}`, name: `Extra ${index}`, category: { key: 'started', state: 'OPEN' } };
        });
        const page = ghReturning(responseWith({ planningNodes: tooMany }));
        expect(() => readIssueNativeState(ISSUE, page.gh)).toThrow(/one page reads only 50/);

        const labels = ghReturning(responseWith({ labels: ['bug'], labelTotalCount: 2 }));
        expect(() => readIssueNativeState(ISSUE, labels.gh)).toThrow(/labels connection is incomplete/);

        const malformedLabel = ghReturning(responseWith({ labelsConnection: { totalCount: 1, nodes: [{ name: 7 }] } }));
        expect(() => readIssueNativeState(ISSUE, malformedLabel.gh)).toThrow(/labels returned malformed data/);

        const closed = ghReturning(responseWith({ issue: { state: 'MERGED' } }));
        expect(() => readIssueNativeState(ISSUE, closed.gh)).toThrow(/native status returned malformed data/);
    });

    it('refuses a GraphQL envelope carrying errors', () => {
        const { gh } = ghReturning(JSON.stringify({ data: null, errors: [{ message: 'preview unavailable' }] }));

        expect(() => readIssueNativeState(ISSUE, gh)).toThrow(/invalid GraphQL envelope/);
    });
});

describe('native issue status classification', () => {
    it('maps the four workflow names by their expected live category', () => {
        for (const definition of WORKFLOW_STATUS_DEFINITIONS) {
            expect(
                classifyWorkflowStatus({
                    name: definition.name,
                    category: { key: definition.category, state: 'OPEN' },
                })
            ).toBe(definition.name);
        }
        expect(() => classifyWorkflowStatus({ name: 'Draft', category: { key: 'draft', state: 'OPEN' } })).toThrow(
            'unrecognized issue status "Draft"'
        );
        expect(() => classifyWorkflowStatus({ name: 'Todo', category: { key: 'started', state: 'OPEN' } })).toThrow(
            /expected OPEN\/planned/
        );
        expect(() => classifyWorkflowStatus({ name: 'Todo', category: { key: 'planned', state: 'CLOSED' } })).toThrow(
            /expected OPEN\/planned/
        );
    });

    it('accepts only an OPEN issue whose recognized native status is Todo', () => {
        expect(() =>
            assertClaimableNativeState(ISSUE, { ...readValid(), status: workflowStatus('Todo') })
        ).not.toThrow();
        expect(() =>
            assertClaimableNativeState(ISSUE, { ...readValid(), status: workflowStatus('In progress') })
        ).toThrow('issue #4342 native status is "In progress"; only Todo can be claimed');
        expect(() => assertClaimableNativeState(ISSUE, { ...readValid(), status: workflowStatus('Backlog') })).toThrow(
            /only Todo can be claimed/
        );
        expect(() => assertClaimableNativeState(ISSUE, { ...readValid(), state: 'CLOSED' })).toThrow(
            'issue #4342 is closed; reopen it or choose open work before claiming'
        );
    });
});

describe('native issue status mutation', () => {
    it('sends the live issue and destination ids as variables, never interpolated into the mutation', () => {
        const state = readValid();
        const { gh, calls } = ghReturning(mutationResponse());

        const updated = setIssueStatus(gh, state, 'In progress');

        expect(updated.status).toEqual(workflowStatus('In progress'));
        expect(calls).toEqual([setIssueStatusArgs(state.issueId, state.workflowStatusIds['In progress'])]);
        expect(calls[0]).toEqual([
            'api',
            'graphql',
            '-f',
            `query=${SET_ISSUE_STATUS_MUTATION}`,
            '-F',
            `issueId=${ISSUE_ID}`,
            '-F',
            'statusId=live_status_in_progress',
        ]);
        expect(calls[0]?.[3]).not.toContain('live_status_in_progress');
        expect(calls[0]?.[3]).not.toContain(ISSUE_ID);
        expect(SET_ISSUE_STATUS_MUTATION).toContain('setIssueStatus(input:{issueId:$issueId,statusId:$statusId})');
    });

    it('refuses a mutation payload for another issue', () => {
        const state = readValid();
        const { gh } = ghReturning(mutationResponse({ id: 'I_some_other_issue' }));

        expect(() => setIssueStatus(gh, state, 'In progress')).toThrow(
            'issue I_kwDO_native_issue native status update returned issue id I_some_other_issue; ' +
                'expected I_kwDO_native_issue'
        );
    });

    it('refuses a mutation payload for the wrong status id, name or category', () => {
        const state = readValid();

        const wrongId = ghReturning(
            mutationResponse({ status: { ...statusNamed('In progress'), id: 'other_status' } })
        );
        expect(() => setIssueStatus(wrongId.gh, state, 'In progress')).toThrow(/returned status id other_status/);

        const wrongName = ghReturning(mutationResponse({ status: statusNamed('In review') }));
        expect(() => setIssueStatus(wrongName.gh, state, 'In progress')).toThrow(/returned status id/);

        const renamed = ghReturning(mutationResponse({ status: { ...statusNamed('In progress'), name: 'Done' } }));
        expect(() => setIssueStatus(renamed.gh, state, 'In progress')).toThrow(
            'issue I_kwDO_native_issue native status update returned status name Done; expected In progress'
        );

        const wrongCategory = ghReturning(
            mutationResponse({
                status: { ...statusNamed('In progress'), category: { key: 'planned', state: 'OPEN' } },
            })
        );
        expect(() => setIssueStatus(wrongCategory.gh, state, 'In progress')).toThrow(
            /returned status category OPEN\/planned; expected OPEN\/started/
        );
    });

    it('refuses a mutation payload that closes the issue or omits the payload', () => {
        const state = readValid();
        const closed = ghReturning(mutationResponse({ state: 'CLOSED' }));
        expect(() => setIssueStatus(closed.gh, state, 'In progress')).toThrow(
            'issue I_kwDO_native_issue native status update returned issue state CLOSED; expected OPEN'
        );

        const missing = ghReturning(JSON.stringify({ data: { setIssueStatus: { issue: null } } }));
        expect(() => setIssueStatus(missing.gh, state, 'In progress')).toThrow(/malformed data/);
    });

    it('refuses to send a mutation for an already closed issue', () => {
        const state = { ...readValid(), state: 'CLOSED' as const };
        const { gh, calls } = ghReturning(mutationResponse());

        expect(() => setIssueStatus(gh, state, 'In progress')).toThrow(/is not open; refusing/);
        expect(calls).toEqual([]);
    });
});
