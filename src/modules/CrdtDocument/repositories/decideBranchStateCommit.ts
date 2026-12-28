import { type BranchStoreState } from '../stores/branchStore';

import { reconcileSessionForLocalCommit } from './applyLocalCommitToSessionBackup';
import { type BranchStateEnvelope } from './branchStateEnvelopeStorage';

export type CommitDecision =
    | { kind: 'write'; next: BranchStateEnvelope }
    | { kind: 'refuse'; reason: 'conflict' | 'session-active' | 'reset-pending' };

/**
 * Decide whether an ordinary local branch-state commit may advance the durable
 * envelope, reconciling any active own session's backup when it does.
 */
export function decideBranchStateCommit({
    envelope,
    expectedRevision,
    next,
    isForeignSession,
    advance,
}: {
    envelope: BranchStateEnvelope;
    expectedRevision: number;
    next: BranchStoreState;
    isForeignSession: (session: BranchStateEnvelope['session']) => boolean;
    advance: (
        envelope: BranchStateEnvelope,
        next: {
            current: BranchStoreState;
            session: BranchStateEnvelope['session'];
        }
    ) => BranchStateEnvelope;
}): CommitDecision {
    if (envelope.reset !== null) {
        // A reset in progress owns the envelope: the list it publishes is
        // decided by whether its replacement bundle commits, and an ordinary
        // write landing in between would be rolled back or finalized away
        // without its author ever learning that it was.
        return { kind: 'refuse', reason: 'reset-pending' };
    }
    if (envelope.revision !== expectedRevision) {
        return { kind: 'refuse', reason: 'conflict' };
    }

    // Another instance's collaboration session owns the envelope. A live
    // session keeps ownership until it ends; an abandoned session's backup is
    // restored at boot once its lifetime lock is free, never overwritten by a
    // local commit.
    if (isForeignSession(envelope.session)) {
        return { kind: 'refuse', reason: 'session-active' };
    }

    const nextSession = reconcileSessionForLocalCommit({
        session: envelope.session,
        previous: envelope.current,
        next,
    });
    return { kind: 'write', next: advance(envelope, { current: next, session: nextSession }) };
}
