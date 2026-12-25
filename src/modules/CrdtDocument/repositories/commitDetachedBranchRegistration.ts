import { type BranchRecord, type BranchStoreState } from '../stores/branchStore';

import { branchStateEnvelopeStorage, type BranchStateEnvelope } from './branchStateEnvelopeStorage';
import { BRANCH_STATE_TRANSACTION_LOCK_NAME, withBranchStateLock } from './withBranchStateLock';

type DetachedRegistrationInput = {
    record: BranchRecord;
    seedEnvelope: () => BranchStateEnvelope;
    isForeignSession: (session: BranchStateEnvelope['session']) => boolean;
    advance: (
        envelope: BranchStateEnvelope,
        next: {
            current: BranchStoreState;
            session: BranchStateEnvelope['session'];
        }
    ) => BranchStateEnvelope;
};

type DetachedRegistrationResult =
    | { status: 'committed'; revision: number }
    | {
          status: 'refused';
          reason: 'session-active' | 'reset-pending' | 'write-failed' | 'storage-unavailable' | 'lock-unavailable';
      };

function applyDetachedBranchRegistration({
    record,
    seedEnvelope,
    isForeignSession,
    advance,
}: DetachedRegistrationInput): DetachedRegistrationResult {
    let envelope: BranchStateEnvelope;
    try {
        envelope = branchStateEnvelopeStorage.read() ?? seedEnvelope();
    } catch {
        return { status: 'refused', reason: 'storage-unavailable' };
    }
    if (envelope.reset !== null) {
        return { status: 'refused', reason: 'reset-pending' };
    }
    if (isForeignSession(envelope.session)) {
        return { status: 'refused', reason: 'session-active' };
    }
    const inCurrent = envelope.current.branches.some((branch) => branch.branchId === record.branchId);
    const inBackup =
        envelope.session === null ||
        envelope.session.backup.branches.some((branch) => branch.branchId === record.branchId);
    if (inCurrent && inBackup) {
        return { status: 'committed', revision: envelope.revision };
    }

    const nextCurrent = inCurrent
        ? envelope.current
        : {
              ...envelope.current,
              branches: [...envelope.current.branches, record],
          };
    const nextSession =
        envelope.session === null || inBackup
            ? envelope.session
            : {
                  ...envelope.session,
                  backup: {
                      ...envelope.session.backup,
                      branches: [...envelope.session.backup.branches, record],
                  },
              };
    const next = advance(envelope, {
        current: nextCurrent,
        session: nextSession,
    });
    try {
        branchStateEnvelopeStorage.write(next);
    } catch {
        return { status: 'refused', reason: 'write-failed' };
    }
    return { status: 'committed', revision: next.revision };
}

/**
 * Append a detached recovery branch to the durable envelope without changing
 * `activeBranchId` and without hydrating this tab's memory projection.
 */
export async function commitDetachedBranchRegistration(
    input: DetachedRegistrationInput
): Promise<DetachedRegistrationResult> {
    const outcome = await withBranchStateLock({
        name: BRANCH_STATE_TRANSACTION_LOCK_NAME,
        run: () => Promise.resolve(applyDetachedBranchRegistration(input)),
    });
    return outcome.status === 'lock-unavailable' ? { status: 'refused', reason: 'lock-unavailable' } : outcome.value;
}
