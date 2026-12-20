import { type AgentRunPendingEffectContinuation } from '../models/AgentRun';

/**
 * Strips a bound `sourceRevision` from a continuation. Escalating a preserved-effects
 * continuation to manual repair withdraws its exact-revision evidence — the store would
 * otherwise recompute `recovery` from policy(effects, sourceRevision) as `reconcile-batch`
 * on the next read, silently erasing the escalation.
 */
function withoutSourceRevision<TContinuation extends AgentRunPendingEffectContinuation>(
    continuation: TContinuation
): Omit<TContinuation, 'sourceRevision'> {
    const { sourceRevision: _sourceRevision, ...next } = continuation;
    return next;
}

export function readManualRepairBase<TContinuation extends AgentRunPendingEffectContinuation>(
    continuation: TContinuation,
    preserveEffects: boolean | undefined
): Omit<TContinuation, 'sourceRevision'> {
    if (preserveEffects) {
        return withoutSourceRevision(continuation);
    }
    return continuation;
}
