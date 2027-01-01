import { type IntentResult } from '../../models/IntentResult';
import { readPendingCreation } from '../readPendingCreation';
import { readPendingCreationRows } from '../readPendingCreationRows';

export function checkPendingCreations(
    snapshot: Parameters<typeof readPendingCreationRows>[0],
    result: Pick<IntentResult, 'actions' | 'removePendingCreations'>
): string | null {
    const { actions, removePendingCreations } = result;
    const rows = readPendingCreationRows(snapshot);
    const removed = new Set(removePendingCreations ?? []);
    if (
        removed.size !== (removePendingCreations?.length ?? 0) ||
        [...removed].some((id) => !rows.some((row) => row.commandId === id))
    ) {
        return 'The selected pending creation cannot be removed from this proposal.';
    }
    const remaining = actions.flatMap((action) => {
        const creation = readPendingCreation(action.type, action.payload);
        return creation === null ? [] : [JSON.stringify(creation)];
    });
    for (const row of rows) {
        if (removed.has(row.commandId)) {
            continue;
        }
        const index = remaining.indexOf(JSON.stringify(row.creation));
        if (index === -1) {
            return `The pending creation "${row.creation.name}" is missing from the replacement.`;
        }
        remaining.splice(index, 1);
    }
    return null;
}
