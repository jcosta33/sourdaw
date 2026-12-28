import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import { type PendingAppActionConfirmation } from '../stores/pendingActionConfirmationStore';

import { readPendingCreation } from './readPendingCreation';

type PendingCreationRow = {
    index: number;
    commandId: string;
    creation: NonNullable<ReturnType<typeof readPendingCreation>>;
};

export function readPendingCreationRows(
    snapshot: PendingAppActionConfirmation['approvalSnapshot']
): PendingCreationRow[] {
    const batch = snapshot.commandBatch;
    if (batch === undefined) {
        return [];
    }
    const parsed = parseVersionedCommandBatchEnvelope(batch.serialized, batch.authority);
    if (parsed.status === 'invalid' || parsed.envelope.commands.length !== snapshot.actions.length) {
        return [];
    }
    const blockedIds = new Set(parsed.envelope.batchLocalBindings.map((binding) => binding.producerCommandId));
    for (const command of parsed.envelope.commands) {
        if (command.dependencyIds.length > 0) {
            blockedIds.add(command.commandId);
            for (const dependencyId of command.dependencyIds) {
                blockedIds.add(dependencyId);
            }
        }
    }
    const blockedSignatures = new Set(
        parsed.envelope.commands.flatMap((command) => {
            const creation = readPendingCreation(command.operation, command.arguments);
            return blockedIds.has(command.commandId) && creation !== null ? [JSON.stringify(creation)] : [];
        })
    );
    const rows = parsed.envelope.commands.flatMap((command, index) => {
        const action = snapshot.actions[index];
        if (action?.type !== command.operation) {
            return [];
        }
        const creation = readPendingCreation(command.operation, command.arguments);
        const actionCreation = readPendingCreation(action.type, action.payload);
        if (
            creation === null ||
            actionCreation === null ||
            JSON.stringify(creation) !== JSON.stringify(actionCreation)
        ) {
            return [];
        }
        return [{ index, commandId: command.commandId, creation }];
    });
    return rows.filter((row) => !blockedSignatures.has(JSON.stringify(row.creation)));
}
