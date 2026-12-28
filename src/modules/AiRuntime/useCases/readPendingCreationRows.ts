import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import { type PendingAppActionConfirmation } from '../stores/pendingActionConfirmationStore';

type Creation =
    | { type: 'addMarker'; name: string; beat: number }
    | { type: 'addSection'; name: string; startBeat: number; endBeat: number }
    | { type: 'addTrack'; name: string; kind: string };

type PendingCreationRow = { index: number; commandId: string; creation: Creation };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPendingCreation(type: string, args: unknown): Creation | null {
    if (!isRecord(args)) {
        return null;
    }
    if (typeof args.name !== 'string' || args.name.length === 0) {
        return null;
    }
    if (type === 'addMarker' && typeof args.beat === 'number') {
        return { type, name: args.name, beat: args.beat };
    }
    if (type === 'addSection' && typeof args.startBeat === 'number' && typeof args.endBeat === 'number') {
        return { type, name: args.name, startBeat: args.startBeat, endBeat: args.endBeat };
    }
    if (type === 'addTrack' && typeof args.kind === 'string') {
        return { type, name: args.name, kind: args.kind };
    }
    return null;
}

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
