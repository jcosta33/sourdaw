import { commandBatchExecutionAuthorityPort } from './commandBatchExecutionAuthorityPort';
import { commandProjectRevisionPort } from './commandProjectRevisionPort';
import { createVerifiedBatchReceipt } from './createVerifiedBatchReceipt';
import { executeAndFinalizeVersionedCommandBatch } from './executeVersionedCommandBatchEnvelope/commitFinalization';
import { admitVersionedCommandBatchExecution } from './executeVersionedCommandBatchEnvelope/idempotencyAdmission';
import { getCommandBatchContentHash } from './getCommandBatchContentHash';
import { parseVersionedCommandBatchEnvelope } from './parseVersionedCommandBatchEnvelope';
import { previewVersionedCommandBatchEnvelope } from './previewVersionedCommandBatchEnvelope';
import { resolveVersionedCommandBatchBindings } from './resolveVersionedCommandBatchBindings';

import type {
    ExecuteVersionedCommandBatchEnvelopeInput,
    ProjectCommitRecoveryState,
} from './executeVersionedCommandBatchEnvelope/contract';

const activeIdempotencyClaims = new Set<string>();

export async function executeVersionedCommandBatchEnvelope(input: ExecuteVersionedCommandBatchEnvelopeInput) {
    const parsed = parseVersionedCommandBatchEnvelope(input.serialized, input.authority);
    if (parsed.status === 'invalid') {
        return { status: 'rejected' as const, reason: parsed.reason, actions: [] as [] };
    }
    const resolvedCommands = resolveVersionedCommandBatchBindings(parsed.envelope);
    const resolvedEnvelope = { ...parsed.envelope, commands: resolvedCommands };
    if (parsed.envelope.mode === 'preview') {
        return previewVersionedCommandBatchEnvelope(resolvedEnvelope);
    }
    const batchContentHash = await getCommandBatchContentHash(parsed.envelope);
    let observedBaseRevision: string | null = null;
    const receiptWarnings: string[] = [];
    try {
        observedBaseRevision = commandProjectRevisionPort.capture();
    } catch (error) {
        receiptWarnings.push(
            `Observed base revision could not be captured: ${error instanceof Error ? error.message : String(error)}`
        );
    }
    const projectCommitRecovery: ProjectCommitRecoveryState = {
        preparation: null,
        receipt: null,
    };
    if (!commandBatchExecutionAuthorityPort.canExecute()) {
        const result = {
            status: 'rejected' as const,
            reason: 'Only the authoritative collaboration host can execute a durable command batch',
            actions: [] as [],
        };
        return {
            ...result,
            receipt: createVerifiedBatchReceipt({
                contentHash: batchContentHash,
                envelope: resolvedEnvelope,
                observedBaseRevision,
                receiptWarnings,
                resultingRevision: observedBaseRevision,
                result,
            }),
        };
    }
    const activeClaimId = `${parsed.envelope.projectId}\u0000${parsed.envelope.idempotencyKey}`;
    const admission = await admitVersionedCommandBatchExecution({
        commandInput: input,
        envelope: parsed.envelope,
        resolvedEnvelope,
        batchContentHash,
        observedBaseRevision,
        receiptWarnings,
        activeClaimId,
        activeIdempotencyClaims,
    });
    if (admission.kind === 'result') {
        return admission.result;
    }
    activeIdempotencyClaims.add(activeClaimId);
    try {
        return await executeAndFinalizeVersionedCommandBatch({
            commandInput: input,
            envelope: parsed.envelope,
            resolvedEnvelope,
            resolvedCommands,
            batchContentHash,
            observedBaseRevision,
            receiptWarnings,
            projectCommitRecovery,
            approvalBinding: admission.approvalBinding,
        });
    } finally {
        activeIdempotencyClaims.delete(activeClaimId);
    }
}
