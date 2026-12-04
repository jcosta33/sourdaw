import { type AgentRunPendingEffectContinuation } from '../models/AgentRun';

/** Keeps only the continuation's own fields: a recovery entry passed as a continuation carries ledger keys a run never stores. */
export function cloneExactPendingEffectContinuation(
    continuation: AgentRunPendingEffectContinuation
): AgentRunPendingEffectContinuation {
    const { batchId, effects, receiptIdentity, recovery, serializedBatch, authority, lastError, sourceRevision } =
        structuredClone(continuation);
    return {
        batchId,
        effects,
        receiptIdentity,
        recovery,
        serializedBatch,
        authority,
        lastError,
        ...(sourceRevision === undefined ? {} : { sourceRevision }),
    };
}
