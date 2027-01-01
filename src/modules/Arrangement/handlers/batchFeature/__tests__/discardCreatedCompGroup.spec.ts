import { beforeEach, describe, expect, it } from 'vitest';

import { type CompGroupEntry, groupCompingStore } from '../../../stores/groupComping';
import { handleDiscardCreatedCompGroup } from '../discardCreatedCompGroup';

function group(id: string, overrides?: Partial<CompGroupEntry>): CompGroupEntry {
    return {
        id,
        name: id,
        trackIds: [],
        takeSets: [],
        activeTakeSetId: null,
        compRegions: [],
        createdAt: '2024-01-01T00:00:00.000Z',
        ...overrides,
    };
}

// Exercised against the real groupComping store rather than a mock, so the guarded
// compare-and-swap — the whole point of this handler — is proven against actual writes.
describe('handleDiscardCreatedCompGroup', () => {
    beforeEach(() => {
        groupCompingStore.set({
            groups: [group('grp-existing'), group('grp-1')],
            activeGroupId: 'grp-1',
            defaultCrossfade: 0.125,
        });
    });

    it('removes exactly the named group and restores the previously active group id', () => {
        const result = handleDiscardCreatedCompGroup.execute({
            type: 'discardCreatedCompGroup',
            payload: { groupId: 'grp-1', expectedActiveGroupId: 'grp-1', replacementActiveGroupId: 'grp-existing' },
        });

        expect(result).toEqual({ status: 'written' });
        const state = groupCompingStore.value;
        expect(state?.groups.map((entry) => entry.id)).toEqual(['grp-existing']);
        expect(state?.activeGroupId).toBe('grp-existing');
    });

    it('conflicts and writes nothing when the active group changed since capture', () => {
        groupCompingStore.set({
            groups: [group('grp-existing'), group('grp-1')],
            activeGroupId: 'grp-existing',
            defaultCrossfade: 0.125,
        });

        const result = handleDiscardCreatedCompGroup.execute({
            type: 'discardCreatedCompGroup',
            payload: { groupId: 'grp-1', expectedActiveGroupId: 'grp-1', replacementActiveGroupId: null },
        });

        expect(result).toEqual({ status: 'conflict' });
        const state = groupCompingStore.value;
        expect(state?.groups.map((entry) => entry.id)).toEqual(['grp-existing', 'grp-1']);
        expect(state?.activeGroupId).toBe('grp-existing');
    });

    it('conflicts when the named group no longer exists', () => {
        const result = handleDiscardCreatedCompGroup.execute({
            type: 'discardCreatedCompGroup',
            payload: { groupId: 'grp-missing', expectedActiveGroupId: 'grp-1', replacementActiveGroupId: null },
        });

        expect(result).toEqual({ status: 'conflict' });
    });

    it('is an internal non-undoable compensation action', () => {
        expect(handleDiscardCreatedCompGroup.undoable).toBe(false);
    });

    it('declares conflict reporting and structural divergence guards', () => {
        expect(handleDiscardCreatedCompGroup.canReportConflict).toBe(true);
        expect(
            handleDiscardCreatedCompGroup.canReapplyAfterDivergence?.(
                {
                    type: 'discardCreatedCompGroup',
                    payload: { groupId: 'grp-1', expectedActiveGroupId: 'grp-1', replacementActiveGroupId: null },
                },
                { actions: [], actionIndex: 0 }
            )
        ).toBe(true);
        expect(
            handleDiscardCreatedCompGroup.canReapplyAfterDivergence?.(
                {
                    type: 'discardCreatedCompGroup',
                    payload: { groupId: '', expectedActiveGroupId: null, replacementActiveGroupId: null },
                },
                { actions: [], actionIndex: 0 }
            )
        ).toBe(false);
    });

    it('validates against live state and prior createCompGroup actions', () => {
        const action = {
            type: 'discardCreatedCompGroup' as const,
            payload: { groupId: 'grp-1', expectedActiveGroupId: 'grp-1', replacementActiveGroupId: 'grp-existing' },
        };
        expect(handleDiscardCreatedCompGroup.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);

        const diverged = {
            type: 'discardCreatedCompGroup' as const,
            payload: { groupId: 'grp-1', expectedActiveGroupId: 'grp-stale', replacementActiveGroupId: null },
        };
        expect(handleDiscardCreatedCompGroup.validate?.(diverged, { actions: [diverged], actionIndex: 0 })).toBe(false);

        const createAction = {
            type: 'createCompGroup' as const,
            payload: {
                name: 'Vocals',
                trackIds: ['t1'],
                groupId: 'grp-new',
                expectedActiveGroupId: 'grp-1',
            },
        };
        const discardAfterCreate = {
            type: 'discardCreatedCompGroup' as const,
            payload: { groupId: 'grp-new', expectedActiveGroupId: 'grp-new', replacementActiveGroupId: 'grp-1' },
        };
        expect(
            handleDiscardCreatedCompGroup.validate?.(discardAfterCreate, {
                actions: [createAction, discardAfterCreate],
                actionIndex: 1,
            })
        ).toBe(true);
    });
});
