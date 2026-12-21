import { describe, expect, it, vi } from 'vitest';

import { ORCHESTRATOR_USER_NODE_ID } from '../githubAppIdentity.ts';
import { parseHandbackArgs } from '../handbackTrackerIssue.ts';
import { readHandbackState } from '../handbackTrackerState.ts';

const claim = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const request = { issue: 42, pullRequest: 43, claim, disposition: 'ready' } as const;
const timeline = [
    { id: 1, event: 'labeled', label: { name: 'status:active' }, actor: { node_id: ORCHESTRATOR_USER_NODE_ID } },
    {
        id: 1,
        event: 'commented',
        body: `Claimed by pnpm issue:claim (sourdaw-claim:v1:${claim}).`,
        user: { node_id: ORCHESTRATOR_USER_NODE_ID },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
    },
];
function nativeStateFixture() {
    return {
        data: {
            repository: {
                issue: {
                    state: 'OPEN',
                    labels: { totalCount: 1, nodes: [{ name: 'status:active' }] },
                    projectItems: {
                        totalCount: 1,
                        nodes: [
                            {
                                id: 'item',
                                isArchived: false,
                                fieldValueByName: { name: 'In progress' },
                                project: {
                                    id: 'project',
                                    fields: {
                                        totalCount: 1,
                                        nodes: [
                                            {
                                                id: 'field',
                                                name: 'Status',
                                                options: [
                                                    { id: 'one', name: 'In progress' },
                                                    { id: 'two', name: 'Ready' },
                                                ],
                                            },
                                        ],
                                    },
                                },
                            },
                        ],
                    },
                },
            },
        },
    };
}
function ghFor(entries: unknown[], state = nativeStateFixture()) {
    return (args: string[]) => (args.includes('graphql') ? JSON.stringify(state) : JSON.stringify([entries]));
}
describe('native handback reader', () => {
    it('preserves distinct comment and lifecycle ID namespaces', () => {
        const state = readHandbackState(request, ghFor(timeline));
        expect(state.events.map((event) => event.id)).toEqual(['event:1', 'comment:1']);
        expect(state.boards[0]).toEqual({
            itemId: 'item',
            projectId: 'project',
            archived: false,
            status: 'In progress',
        });
    });
    it('returns the exact preflight IDs for the destination', () => {
        const receive = vi.fn();
        readHandbackState(request, ghFor(timeline), receive);
        expect(receive).toHaveBeenCalledOnce();
        expect(receive).toHaveBeenCalledWith([
            { projectId: 'project', itemId: 'item', fieldId: 'field', optionId: 'two', destination: 'Ready' },
        ]);
    });
    it('refuses an edited claim', () => {
        expect(() =>
            readHandbackState(request, ghFor([timeline[0], { ...timeline[1], updated_at: '2026-01-02T00:00:00Z' }]))
        ).toThrow(/edited/);
    });
    it('rejects malformed and duplicate lifecycle event IDs', () => {
        const event = { id: 2, event: 'closed', actor: { node_id: ORCHESTRATOR_USER_NODE_ID } };
        expect(() => readHandbackState(request, ghFor([...timeline, event, event]))).toThrow(/duplicate/);
        expect(() => readHandbackState(request, ghFor([...timeline, { ...event, id: 0 }]))).toThrow(/invalid event ID/);
    });
    it('keeps archived cards visible for the transition guard', () => {
        const state = nativeStateFixture();
        const item = state.data.repository.issue.projectItems.nodes[0];
        if (!item) {
            throw new Error('missing fixture item');
        }
        item.isArchived = true;
        const gh = ghFor(timeline, state);
        expect(readHandbackState(request, gh).boards).toEqual([
            { itemId: 'item', projectId: 'project', archived: true, status: 'In progress' },
        ]);
    });
    it('preflights every additional card destination before returning state', () => {
        const state = nativeStateFixture();
        const items = state.data.repository.issue.projectItems;
        const first = items.nodes[0];
        if (!first) {
            throw new Error('missing fixture item');
        }
        const extra = structuredClone(first);
        const field = extra.project.fields.nodes[0];
        if (!field) {
            throw new Error('missing fixture Status field');
        }
        extra.id = 'second';
        extra.project.id = 'other';
        field.options = [{ id: 'one', name: 'In progress' }];
        items.nodes.push(extra);
        items.totalCount = 2;
        const gh = ghFor(timeline, state);
        const receive = vi.fn();
        expect(() => readHandbackState(request, gh, receive)).toThrow(/Ready/);
        expect(receive).not.toHaveBeenCalled();
    });
    it('parses only the full explicit CLI request', () => {
        expect(parseHandbackArgs(['42', '--pr', '43', '--claim', claim, '--status', 'ready'])).toEqual(request);
        expect(() => parseHandbackArgs(['42', '--pr', '43', '--claim', claim, '--status', 'done'])).toThrow();
    });
});
