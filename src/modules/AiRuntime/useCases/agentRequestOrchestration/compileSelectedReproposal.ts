import { compilePartialCommandBatchAcceptance, previewVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import type { PendingAppActionConfirmation } from '../../stores/pendingActionConfirmationStore';

type WorkingBatch = NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>;
type ReproposePendingChatActionsResult = { status: 'rejected' | 'conflicted'; reason: string };

type SubsetSelection =
    | { status: 'selected'; workingBatch: WorkingBatch; includedOriginalCommandIds: readonly string[] }
    | Extract<ReproposePendingChatActionsResult, { status: 'rejected' | 'conflicted' }>;

/**
 * Compile the selected groups and everything they depend on into a standalone batch. The
 * preview mints the selection token partial acceptance requires and is released either way,
 * because a retained preview workspace outlives the decision it was opened for.
 */
export function compileSelectedSubset(
    confirmation: PendingAppActionConfirmation,
    envelope: Parameters<typeof previewVersionedCommandBatchEnvelope>[0],
    selectedIntentGroupIds: readonly string[]
): SubsetSelection {
    const preview = previewVersionedCommandBatchEnvelope(envelope);
    if (preview.status === 'conflicted') {
        return { status: 'conflicted', reason: preview.reason };
    }
    if (preview.status === 'no-op') {
        return { status: 'rejected', reason: 'The proposal no longer changes the project.' };
    }
    if (preview.status !== 'previewed') {
        return { status: 'rejected', reason: preview.reason };
    }
    try {
        const compiled = compilePartialCommandBatchAcceptance({
            batchId: crypto.randomUUID(),
            previewSelection: preview.partialAcceptance,
            runId: confirmation.runId,
            selectedIntentGroupIds,
        });
        if (compiled.status === 'rejected') {
            return { status: 'rejected', reason: compiled.reason };
        }
        return {
            status: 'selected',
            workingBatch: { authority: compiled.authority, serialized: compiled.serialized },
            includedOriginalCommandIds: compiled.includedOriginalCommandIds,
        };
    } finally {
        preview.resource.release();
    }
}
