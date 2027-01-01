import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleCreateCompGroup } from '../handleCreateCompGroup';

const mocks = vi.hoisted(() => ({
    createCompGroup: vi.fn(),
    groupCompingStoreValue: {
        value: null as { activeGroupId: string | null; groups: Array<{ id: string }> } | null,
    },
}));

vi.mock('../../../useCases/groupComping/compGroupOperations/createCompGroup', () => ({
    createCompGroup: mocks.createCompGroup,
}));

vi.mock('../../../stores/groupComping', () => ({
    groupCompingStore: {
        get value() {
            return mocks.groupCompingStoreValue.value;
        },
    },
}));

describe('handleCreateCompGroup', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.groupCompingStoreValue.value = null;
    });

    it('executes createCompGroup with name, trackIds and the materialized group id', () => {
        mocks.createCompGroup.mockReturnValue(true);

        const result = handleCreateCompGroup.execute({
            type: 'createCompGroup',
            payload: { name: 'Drums', trackIds: ['t1', 't2'], groupId: 'grp-1' },
        });

        expect(mocks.createCompGroup).toHaveBeenCalledWith('Drums', ['t1', 't2'], 'grp-1');
        expect(result).toEqual({ status: 'written' });
    });

    it('reports no-write when the comp-group store was unavailable and no group was created', () => {
        // Reporting `written` here files an undo entry for a write that never happened.
        // Its inverse can only ever conflict, and a conflicted entry stays at the top of
        // the stack refusing every later undo press.
        mocks.createCompGroup.mockReturnValue(false);

        const result = handleCreateCompGroup.execute({
            type: 'createCompGroup',
            payload: { name: 'Drums', trackIds: ['t1'], groupId: 'grp-1' },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('provides a description', () => {
        const desc = handleCreateCompGroup.describe({
            type: 'createCompGroup',
            payload: { name: 'Test', trackIds: [], groupId: 'grp-1' },
        });
        expect(desc.label).toBe('Create Comp Group');
    });

    it('emits an inverse naming exactly the materialized group id and the previously active group', () => {
        mocks.groupCompingStoreValue.value = { activeGroupId: 'grp-previous', groups: [{ id: 'grp-previous' }] };

        const desc = handleCreateCompGroup.describe({
            type: 'createCompGroup',
            payload: { name: 'Drums', trackIds: ['t1'], groupId: 'grp-1' },
        });

        expect(desc.inverseAction).toEqual({
            type: 'discardCreatedCompGroup',
            payload: {
                groupId: 'grp-1',
                expectedActiveGroupId: 'grp-1',
                replacementActiveGroupId: 'grp-previous',
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'createCompGroup',
            payload: {
                name: 'Drums',
                trackIds: ['t1'],
                groupId: 'grp-1',
                expectedActiveGroupId: 'grp-previous',
            },
        });
    });

    it('emits no inverse when the group id was never materialized', () => {
        const desc = handleCreateCompGroup.describe({
            type: 'createCompGroup',
            payload: { name: 'Drums', trackIds: ['t1'] },
        });

        expect(desc.inverseAction).toBeNull();
    });

    it('is undoable and declares conflict reporting and structural divergence guard', () => {
        expect(handleCreateCompGroup.undoable).toBe(true);
        expect(handleCreateCompGroup.canReportConflict).toBe(true);
        expect(
            handleCreateCompGroup.canReapplyAfterDivergence?.(
                {
                    type: 'createCompGroup',
                    payload: { name: 'Drums', trackIds: [], groupId: 'grp-1', expectedActiveGroupId: null },
                },
                { actions: [], actionIndex: 0 }
            )
        ).toBe(true);
        expect(
            handleCreateCompGroup.canReapplyAfterDivergence?.(
                {
                    type: 'createCompGroup',
                    payload: { name: 'Drums', trackIds: [], groupId: 'grp-1' },
                },
                { actions: [], actionIndex: 0 }
            )
        ).toBe(false);
        expect(
            handleCreateCompGroup.canReapplyAfterDivergence?.(
                {
                    type: 'createCompGroup',
                    payload: { name: 'Drums', trackIds: [], expectedActiveGroupId: null },
                },
                { actions: [], actionIndex: 0 }
            )
        ).toBe(false);
        expect(
            handleCreateCompGroup.canReapplyAfterDivergence?.(
                {
                    type: 'createCompGroup',
                    payload: { name: 'Drums', trackIds: [], groupId: '', expectedActiveGroupId: null },
                },
                { actions: [], actionIndex: 0 }
            )
        ).toBe(false);
    });

    it('conflicts when expectedActiveGroupId diverges or groupId already exists', () => {
        mocks.groupCompingStoreValue.value = { activeGroupId: 'grp-live', groups: [{ id: 'grp-live' }] };

        const divergedActive = {
            type: 'createCompGroup' as const,
            payload: { name: 'Drums', trackIds: [], groupId: 'grp-new', expectedActiveGroupId: 'grp-stale' },
        };
        expect(handleCreateCompGroup.validate?.(divergedActive, { actions: [divergedActive], actionIndex: 0 })).toBe(
            false
        );
        expect(handleCreateCompGroup.execute(divergedActive)).toEqual({ status: 'conflict' });
        expect(mocks.createCompGroup).not.toHaveBeenCalled();

        const duplicateId = {
            type: 'createCompGroup' as const,
            payload: { name: 'Drums', trackIds: [], groupId: 'grp-live' },
        };
        expect(handleCreateCompGroup.validate?.(duplicateId, { actions: [duplicateId], actionIndex: 0 })).toBe(false);
        expect(handleCreateCompGroup.execute(duplicateId)).toEqual({ status: 'conflict' });
        expect(mocks.createCompGroup).not.toHaveBeenCalled();
    });

    it('validates sequential createCompGroup after prior create or discard in the same batch', () => {
        mocks.groupCompingStoreValue.value = { activeGroupId: 'grp-a', groups: [{ id: 'grp-a' }] };
        const discardA = {
            type: 'discardCreatedCompGroup' as const,
            payload: { groupId: 'grp-a', expectedActiveGroupId: 'grp-a', replacementActiveGroupId: null },
        };
        const createB = {
            type: 'createCompGroup' as const,
            payload: { name: 'B', trackIds: [], groupId: 'grp-b', expectedActiveGroupId: null },
        };
        expect(handleCreateCompGroup.validate?.(createB, { actions: [discardA, createB], actionIndex: 1 })).toBe(true);
    });

    it('returns false from validate when groupCompingStore is null and projects prior batch actions in describe', () => {
        const createA = {
            type: 'createCompGroup' as const,
            payload: { name: 'A', trackIds: [], groupId: 'grp-a', expectedActiveGroupId: null },
        };
        const createB = {
            type: 'createCompGroup' as const,
            payload: { name: 'B', trackIds: [], groupId: 'grp-b', expectedActiveGroupId: 'grp-a' },
        };
        expect(handleCreateCompGroup.validate?.(createA, { actions: [createA], actionIndex: 0 })).toBe(false);
        const createWithoutExpected = {
            type: 'createCompGroup' as const,
            payload: { name: 'A', trackIds: [], groupId: 'grp-a' },
        };
        expect(
            handleCreateCompGroup.validate?.(createWithoutExpected, {
                actions: [createWithoutExpected],
                actionIndex: 0,
            })
        ).toBe(false);
        expect(
            handleCreateCompGroup.describe(createA, { actions: [createA], actionIndex: 0 }).inverseAction
        ).toBeNull();

        mocks.groupCompingStoreValue.value = { activeGroupId: null, groups: [] };
        const descB = handleCreateCompGroup.describe(createB, { actions: [createA, createB], actionIndex: 1 });
        expect(descB.inverseAction).toEqual({
            type: 'discardCreatedCompGroup',
            payload: {
                groupId: 'grp-b',
                expectedActiveGroupId: 'grp-b',
                replacementActiveGroupId: 'grp-a',
            },
        });
        expect(descB.redoAction).toEqual({
            type: 'createCompGroup',
            payload: {
                name: 'B',
                trackIds: [],
                groupId: 'grp-b',
                expectedActiveGroupId: 'grp-a',
            },
        });
    });
});
