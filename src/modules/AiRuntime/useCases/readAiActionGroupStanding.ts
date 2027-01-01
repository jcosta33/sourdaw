import { type UndoHistoryStoreState } from '#/modules/Command/stores';

import { type AiActionGroup } from '../stores/aiActionHistoryStore';

type UndoHistoryGroupRef = Pick<UndoHistoryStoreState['past'][number], 'groupId'>;

export function readAiActionGroupStanding(
    group: Pick<AiActionGroup, 'groupId' | 'executionKind'>,
    history: {
        readonly past: readonly UndoHistoryGroupRef[];
        readonly future: readonly UndoHistoryGroupRef[];
    },
    activeComparisonGroupId: string | null = null
): 'runtime' | 'applied' | 'undone' | 'unavailable' {
    if (group.executionKind === 'runtime') {
        return 'runtime';
    }
    if (activeComparisonGroupId !== null && activeComparisonGroupId === group.groupId) {
        return 'applied';
    }

    const inPast = history.past.some((entry) => entry.groupId === group.groupId);
    const inFuture = history.future.some((entry) => entry.groupId === group.groupId);

    if (inPast && !inFuture) {
        return 'applied';
    }
    if (inFuture && !inPast) {
        return 'undone';
    }
    return 'unavailable';
}
