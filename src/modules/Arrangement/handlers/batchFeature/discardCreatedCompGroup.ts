import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { groupCompingStore } from '../../stores/groupComping';

type ProjectedCompGroupState = {
    activeGroupId: string | null;
    groups: Array<{ id: string }>;
};

export function projectCompGroupState(context: HandlerValidationContext): ProjectedCompGroupState | null {
    const initial = groupCompingStore.value;
    if (!initial) {
        return null;
    }
    let activeGroupId = initial.activeGroupId;
    let groups = initial.groups.map((group) => ({ id: group.id }));
    for (const priorAction of context.actions.slice(0, context.actionIndex)) {
        if (priorAction.type === 'createCompGroup') {
            if (
                priorAction.payload.expectedActiveGroupId !== undefined &&
                activeGroupId !== priorAction.payload.expectedActiveGroupId
            ) {
                return null;
            }
            const nextId = priorAction.payload.groupId;
            if (nextId !== undefined) {
                if (groups.some((group) => group.id === nextId)) {
                    return null;
                }
                groups = [...groups, { id: nextId }];
                activeGroupId = nextId;
            }
        } else if (priorAction.type === 'discardCreatedCompGroup') {
            if (
                activeGroupId !== priorAction.payload.expectedActiveGroupId ||
                !groups.some((group) => group.id === priorAction.payload.groupId)
            ) {
                return null;
            }
            groups = groups.filter((group) => group.id !== priorAction.payload.groupId);
            activeGroupId = priorAction.payload.replacementActiveGroupId;
        }
    }
    return { activeGroupId, groups };
}

export const handleDiscardCreatedCompGroup = createHandler<'discardCreatedCompGroup'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.groupId.length > 0,
    validate: (action, context) => {
        const projected = projectCompGroupState(context);
        return Boolean(
            projected &&
            projected.activeGroupId === action.payload.expectedActiveGroupId &&
            projected.groups.some((group) => group.id === action.payload.groupId)
        );
    },
    execute: (action) => {
        const state = groupCompingStore.value;
        const groupStillExists = state?.groups.some((group) => group.id === action.payload.groupId) ?? false;
        // Guarded the same way `restoreSoloSafe` guards its compare-and-swap: only remove
        // the group, and only hand `activeGroupId` back to the caller's replacement, while
        // live state still matches what this command's `execute` produced. Anything else —
        // the active group already changed, or the group itself is already gone — means
        // some other write landed in between, and blindly overwriting `activeGroupId` would
        // clobber it.
        if (!state || state.activeGroupId !== action.payload.expectedActiveGroupId || !groupStillExists) {
            return { status: 'conflict' };
        }
        groupCompingStore.set({
            ...state,
            groups: state.groups.filter((group) => group.id !== action.payload.groupId),
            activeGroupId: action.payload.replacementActiveGroupId,
        });
        return { status: 'written' };
    },
    describe: () => ({ label: 'Discard created comp group', inverseAction: null }),
    undoable: false,
});
