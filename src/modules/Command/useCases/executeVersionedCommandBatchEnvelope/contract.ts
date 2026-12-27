import type { AppAction, ExecuteOptions } from '#/utils/handlerContract';
import type { CommandBatchAuthority } from '../../models/VersionedCommandBatchEnvelope';
import type { CommandApprovalBinding } from '../commandApprovalBinding';
import type { createVerifiedBatchReceipt } from '../createVerifiedBatchReceipt';

export type ExecuteVersionedCommandBatchEnvelopeInput = {
    authority: CommandBatchAuthority;
    approvalBinding?: CommandApprovalBinding;
    /** @deprecated A boolean is not proof of exact approval and never authorizes execution. */
    confirmed?: boolean;
    serialized: string;
    options?: ExecuteOptions & {
        /** Persist caller-owned recovery state while the exact project checkpoint is being journaled. */
        onProjectCommitCheckpoint?: (result: { receipt: ReturnType<typeof createVerifiedBatchReceipt> }) => {
            promote: (result: { receipt: ReturnType<typeof createVerifiedBatchReceipt> }) => void;
            discard: () => void;
        } | void;
        /** Observe the exact durable receipt and revision after the final project checkpoint becomes visible. */
        onProjectCommitFinalized?: (result: {
            receipt: ReturnType<typeof createVerifiedBatchReceipt>;
            revision: string;
        }) => void;
        /** Observe why exact post-checkpoint evidence could not be provided after a durable project commit. */
        onProjectCommitFinalizationUnavailable?: (result: { reason: string }) => void;
        /** Refuse final checkpoint evidence when the caller's project-write authority was invalidated. */
        shouldFinalizeProjectCommit?: () => boolean;
        /** Observe the storage commit before deferred post-commit effects begin. */
        onCommitted?: (actions: readonly AppAction[]) => void;
    };
    onProjectCommitPrepared?: () => void;
};

export type ProjectCommitRecoveryPreparation = Exclude<
    ReturnType<
        NonNullable<NonNullable<ExecuteVersionedCommandBatchEnvelopeInput['options']>['onProjectCommitCheckpoint']>
    >,
    void
>;

export type ProjectCommitRecoveryState = {
    receipt: ReturnType<typeof createVerifiedBatchReceipt> | null;
    preparation: ProjectCommitRecoveryPreparation | null;
};
