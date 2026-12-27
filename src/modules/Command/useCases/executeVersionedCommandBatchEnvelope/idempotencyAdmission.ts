import { commandBatchIdempotencyPort } from '../commandBatchIdempotencyPort';
import { createVerifiedBatchReceipt } from '../createVerifiedBatchReceipt';
import { getProjectCommandBatchIdempotencyCheckpoint } from '../getProjectCommandBatchIdempotencyCheckpoint';
import { parseStoredVerifiedBatchReceipt } from '../parseStoredVerifiedBatchReceipt';

import type { VersionedCommandBatchEnvelope } from '../../models/VersionedCommandBatchEnvelope';
import type { CommandApprovalBinding } from '../commandApprovalBinding';
import type { ExecuteVersionedCommandBatchEnvelopeInput } from './contract';

type AdmissionContext = {
    envelope: VersionedCommandBatchEnvelope;
    resolvedEnvelope: VersionedCommandBatchEnvelope;
    batchContentHash: string;
    observedBaseRevision: string | null;
    receiptWarnings: readonly string[];
};

function parseEnvelopeStoredReceipt(input: {
    envelope: VersionedCommandBatchEnvelope;
    batchContentHash: string;
    serializedReceipt: string;
}) {
    return parseStoredVerifiedBatchReceipt({
        baseRevision: input.envelope.baseRevision,
        batchId: input.envelope.batchId,
        commands: input.envelope.commands,
        contentHash: input.batchContentHash,
        runId: input.envelope.runId,
        serializedReceipt: input.serializedReceipt,
    });
}

function rejectionWithoutReceipt(reason: string) {
    return { status: 'rejected' as const, reason, actions: [] as [] };
}

function idempotentReplay(receipt: NonNullable<ReturnType<typeof parseEnvelopeStoredReceipt>>) {
    return { status: 'idempotent-replay' as const, actions: [] as [], receipt };
}

function rejectionWithReceipt(input: { status: 'rejected' | 'ambiguous'; reason: string; context: AdmissionContext }) {
    const result = { status: input.status, reason: input.reason, actions: [] as [] };
    return {
        ...result,
        receipt: createVerifiedBatchReceipt({
            contentHash: input.context.batchContentHash,
            envelope: input.context.resolvedEnvelope,
            observedBaseRevision: input.context.observedBaseRevision,
            receiptWarnings: input.context.receiptWarnings,
            resultingRevision: input.context.observedBaseRevision,
            result,
        }),
    };
}

function idempotencyAdmissionFailed(error: unknown, context: AdmissionContext) {
    return rejectionWithReceipt({
        status: 'rejected',
        reason: `Command batch idempotency admission failed: ${error instanceof Error ? error.message : String(error)}`,
        context,
    });
}

function recoveryCheckpointOutcome(input: {
    recoveryCheckpoint: ReturnType<typeof getProjectCommandBatchIdempotencyCheckpoint>;
    envelope: VersionedCommandBatchEnvelope;
    batchContentHash: string;
    storedReceipt: NonNullable<ReturnType<typeof parseEnvelopeStoredReceipt>>;
}) {
    if (input.recoveryCheckpoint.status === 'complete') {
        const completedReceipt = parseEnvelopeStoredReceipt({
            envelope: input.envelope,
            batchContentHash: input.batchContentHash,
            serializedReceipt: input.recoveryCheckpoint.serializedReceipt,
        });
        if (!completedReceipt) {
            return rejectionWithoutReceipt('Stored project idempotency receipt is invalid');
        }
        return idempotentReplay(completedReceipt);
    }
    if (input.recoveryCheckpoint.status === 'unsupported-schema') {
        return rejectionWithoutReceipt('Project idempotency ledger schema is unsupported');
    }
    if (input.recoveryCheckpoint.status === 'conflict') {
        return rejectionWithoutReceipt('Idempotency key was already used for different batch content');
    }
    if (input.recoveryCheckpoint.status === 'missing') {
        return {
            status: 'ambiguous' as const,
            reason: 'Project idempotency checkpoint disappeared during external-effect recovery',
            actions: [] as [],
            receipt: input.storedReceipt,
        };
    }
    const recoveryReceipt = parseEnvelopeStoredReceipt({
        envelope: input.envelope,
        batchContentHash: input.batchContentHash,
        serializedReceipt: input.recoveryCheckpoint.serializedReceipt,
    });
    if (!recoveryReceipt) {
        return rejectionWithoutReceipt('Stored project idempotency receipt is invalid');
    }
    return {
        status: 'ambiguous' as const,
        actions: [] as [],
        reason: 'Pending project checkpoint recovery requires exact post-commit project revision evidence.',
        receipt: recoveryReceipt,
    };
}

async function pendingProjectCheckpointAdmission(input: {
    envelope: VersionedCommandBatchEnvelope;
    batchContentHash: string;
    storedReceipt: NonNullable<ReturnType<typeof parseEnvelopeStoredReceipt>>;
}) {
    const leaseAcquired = await commandBatchIdempotencyPort.tryAcquireRecoveryLease({
        projectId: input.envelope.projectId,
        idempotencyKey: input.envelope.idempotencyKey,
        contentHash: input.batchContentHash,
    });
    if (leaseAcquired !== true) {
        return {
            status: 'ambiguous' as const,
            reason: 'Command batch external-effect recovery is already in progress',
            actions: [] as [],
            receipt: input.storedReceipt,
        };
    }
    try {
        const recoveryCheckpoint = getProjectCommandBatchIdempotencyCheckpoint({
            projectId: input.envelope.projectId,
            idempotencyKey: input.envelope.idempotencyKey,
            contentHash: input.batchContentHash,
        });
        return recoveryCheckpointOutcome({
            recoveryCheckpoint,
            envelope: input.envelope,
            batchContentHash: input.batchContentHash,
            storedReceipt: input.storedReceipt,
        });
    } finally {
        try {
            await commandBatchIdempotencyPort.release({
                projectId: input.envelope.projectId,
                idempotencyKey: input.envelope.idempotencyKey,
                contentHash: input.batchContentHash,
            });
        } catch (error) {
            // The recovery outcome remains authoritative; repository release is best effort.
            void error;
        }
    }
}

async function existingProjectCheckpointOutcome(input: {
    projectCheckpoint: ReturnType<typeof getProjectCommandBatchIdempotencyCheckpoint>;
    context: AdmissionContext;
}) {
    const checkpoint = input.projectCheckpoint;
    if (checkpoint.status === 'unsupported-schema') {
        return rejectionWithReceipt({
            status: 'rejected',
            reason: 'Project idempotency ledger schema is unsupported',
            context: input.context,
        });
    }
    if (checkpoint.status === 'conflict') {
        return rejectionWithReceipt({
            status: 'rejected',
            reason: 'Idempotency key was already used for different batch content',
            context: input.context,
        });
    }
    if (checkpoint.status === 'complete') {
        const receipt = parseEnvelopeStoredReceipt({
            envelope: input.context.envelope,
            batchContentHash: input.context.batchContentHash,
            serializedReceipt: checkpoint.serializedReceipt,
        });
        if (!receipt) {
            return rejectionWithoutReceipt('Stored project idempotency receipt is invalid');
        }
        return idempotentReplay(receipt);
    }
    if (checkpoint.status === 'pending') {
        const storedReceipt = parseEnvelopeStoredReceipt({
            envelope: input.context.envelope,
            batchContentHash: input.context.batchContentHash,
            serializedReceipt: checkpoint.serializedReceipt,
        });
        if (!storedReceipt) {
            return rejectionWithoutReceipt('Stored project idempotency receipt is invalid');
        }
        return pendingProjectCheckpointAdmission({
            envelope: input.context.envelope,
            batchContentHash: input.context.batchContentHash,
            storedReceipt,
        });
    }
    return null;
}

function priorLookupOutcome(
    prior: Awaited<ReturnType<typeof commandBatchIdempotencyPort.lookup>>,
    context: AdmissionContext
) {
    if (prior.status !== 'complete') {
        return null;
    }
    const receipt = parseEnvelopeStoredReceipt({
        envelope: context.envelope,
        batchContentHash: context.batchContentHash,
        serializedReceipt: prior.serializedReceipt,
    });
    if (!receipt) {
        return rejectionWithoutReceipt('Stored idempotency receipt is invalid');
    }
    return idempotentReplay(receipt);
}

function claimOutcome(claim: Awaited<ReturnType<typeof commandBatchIdempotencyPort.claim>>, context: AdmissionContext) {
    if (claim.status === 'complete') {
        const receipt = parseEnvelopeStoredReceipt({
            envelope: context.envelope,
            batchContentHash: context.batchContentHash,
            serializedReceipt: claim.serializedReceipt,
        });
        if (!receipt) {
            return rejectionWithoutReceipt('Stored idempotency receipt is invalid');
        }
        return idempotentReplay(receipt);
    }
    if (claim.status === 'conflict') {
        return rejectionWithReceipt({
            status: 'rejected',
            reason: 'Idempotency key was already used for different batch content',
            context,
        });
    }
    if (claim.status === 'pending') {
        return rejectionWithReceipt({
            status: 'ambiguous',
            reason: 'An identical command batch is already in progress',
            context,
        });
    }
    return null;
}

export async function admitVersionedCommandBatchExecution(input: {
    commandInput: ExecuteVersionedCommandBatchEnvelopeInput;
    envelope: VersionedCommandBatchEnvelope;
    resolvedEnvelope: VersionedCommandBatchEnvelope;
    batchContentHash: string;
    observedBaseRevision: string | null;
    receiptWarnings: string[];
    activeClaimId: string;
    activeIdempotencyClaims: ReadonlySet<string>;
}) {
    const context: AdmissionContext = {
        envelope: input.envelope,
        resolvedEnvelope: input.resolvedEnvelope,
        batchContentHash: input.batchContentHash,
        observedBaseRevision: input.observedBaseRevision,
        receiptWarnings: input.receiptWarnings,
    };
    try {
        let projectCheckpoint: ReturnType<typeof getProjectCommandBatchIdempotencyCheckpoint>;
        if (input.activeIdempotencyClaims.has(input.activeClaimId)) {
            projectCheckpoint = { status: 'missing' };
        } else {
            projectCheckpoint = getProjectCommandBatchIdempotencyCheckpoint({
                projectId: input.envelope.projectId,
                idempotencyKey: input.envelope.idempotencyKey,
                contentHash: input.batchContentHash,
            });
        }
        const checkpointOutcome = await existingProjectCheckpointOutcome({
            projectCheckpoint,
            context,
        });
        if (checkpointOutcome) {
            return { kind: 'result' as const, result: checkpointOutcome };
        }
        const prior = await commandBatchIdempotencyPort.lookup({
            projectId: input.envelope.projectId,
            idempotencyKey: input.envelope.idempotencyKey,
            contentHash: input.batchContentHash,
        });
        const priorOutcome = priorLookupOutcome(prior, context);
        if (priorOutcome) {
            return { kind: 'result' as const, result: priorOutcome };
        }
    } catch (error) {
        return { kind: 'result' as const, result: idempotencyAdmissionFailed(error, context) };
    }
    const approvalBinding: CommandApprovalBinding | undefined = input.commandInput.approvalBinding;
    if (!approvalBinding) {
        return {
            kind: 'result' as const,
            result: rejectionWithReceipt({
                status: 'rejected',
                reason: 'Commit batch requires an exact approval binding',
                context,
            }),
        };
    }
    try {
        const claim = await commandBatchIdempotencyPort.claim({
            projectId: input.envelope.projectId,
            idempotencyKey: input.envelope.idempotencyKey,
            contentHash: input.batchContentHash,
            reclaimPending: true,
        });
        const claimOutcomeResult = claimOutcome(claim, context);
        if (claimOutcomeResult) {
            return { kind: 'result' as const, result: claimOutcomeResult };
        }
    } catch (error) {
        return { kind: 'result' as const, result: idempotencyAdmissionFailed(error, context) };
    }
    return { kind: 'admitted' as const, approvalBinding };
}
