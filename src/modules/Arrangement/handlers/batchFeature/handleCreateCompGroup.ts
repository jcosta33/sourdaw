import { createHandler } from '#/utils/createHandler';

import { groupCompingStore } from '../../stores/groupComping';
import { createCompGroup } from '../../useCases/groupComping/compGroupOperations/createCompGroup';

import { projectCompGroupState } from './discardCreatedCompGroup';
import { isCreateCompGroupSessionEntry } from './isCreateCompGroupSessionEntry';

export const handleCreateCompGroup = createHandler<'createCompGroup'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        Boolean(action.payload.groupId) && action.payload.expectedActiveGroupId !== undefined,
    validate: (action, context) => {
        const projected = projectCompGroupState(context);
        if (!projected) {
            return false;
        }
        if (
            action.payload.expectedActiveGroupId !== undefined &&
            projected.activeGroupId !== action.payload.expectedActiveGroupId
        ) {
            return false;
        }
        if (
            action.payload.groupId !== undefined &&
            projected.groups.some((group) => group.id === action.payload.groupId)
        ) {
            return false;
        }
        return true;
    },
    execute: (alpha) => {
        const state = groupCompingStore.value;
        if (
            alpha.payload.expectedActiveGroupId !== undefined &&
            (!state || state.activeGroupId !== alpha.payload.expectedActiveGroupId)
        ) {
            return { status: 'conflict' };
        }
        if (
            alpha.payload.groupId !== undefined &&
            (state?.groups.some((group) => group.id === alpha.payload.groupId) ?? false)
        ) {
            return { status: 'conflict' };
        }
        const created = createCompGroup(alpha.payload.name, alpha.payload.trackIds, alpha.payload.groupId);
        return { status: created ? 'written' : 'no-write' };
    },
    describe: (alpha, context) => {
        const label = 'Create Comp Group';
        const groupId = alpha.payload.groupId;
        // `groupId` is materialized before `describe` runs (see
        // `materializeCommandApplicationIds`). Its absence means the command layer never
        // assigned an id for this dispatch, so there is nothing for an inverse to name.
        if (!groupId) {
            return { label, inverseAction: null };
        }
        let previousActiveGroupId: string | null;
        if (context) {
            const projected = projectCompGroupState(context);
            if (!projected) {
                return { label, inverseAction: null };
            }
            previousActiveGroupId = projected.activeGroupId;
        } else {
            previousActiveGroupId = groupCompingStore.value?.activeGroupId ?? null;
        }
        return {
            label,
            inverseAction: {
                type: 'discardCreatedCompGroup',
                payload: {
                    groupId,
                    // Creation always overwrites `activeGroupId` with the new group's id
                    // (see `createCompGroup`), so that is what the guard on undo expects
                    // to still find live before it removes anything.
                    expectedActiveGroupId: groupId,
                    // Captured live, before `execute` runs, so undo restores whatever was
                    // active immediately prior to this command rather than assuming none.
                    replacementActiveGroupId: previousActiveGroupId,
                },
            },
            redoAction: {
                type: 'createCompGroup',
                payload: {
                    ...alpha.payload,
                    groupId,
                    expectedActiveGroupId: previousActiveGroupId,
                },
            },
        };
    },
    validateSessionEntry: isCreateCompGroupSessionEntry,
    undoable: true,
});
