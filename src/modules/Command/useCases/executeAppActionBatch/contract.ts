import { createVersionedCommandReceipt } from '../createVersionedCommandReceipt';

import type { logger } from '#/infra/logger/appLogger';
import type { runWithAutomergeStorageTransaction } from '#/infra/store/storage/createAutomergeStorage';
import type {
    ActionHandler,
    AppAction,
    ExecuteOptions,
    HandlerAfterCommit,
    HandlerCommitValidation,
    HandlerDescribeResult,
    HandlerPostCommitEffect,
    HandlerValidationContext,
} from '#/utils/handlerContract';
import type { VersionedCommandEnvelope, VersionedCommandReceipt } from '../../models/VersionedCommandEnvelope';
import type { CommandBatchValidationPreparation } from '../commandBatchValidation';

export type ExecutedBatchAction = {
    action: AppAction;
    label: string;
    receipt?: VersionedCommandReceipt;
};

export type PendingPostCommitEffectBase = {
    commandId: string;
    operation: AppAction['type'];
    reason: string;
    state: 'pending';
};

export type PendingPostCommitEffect = PendingPostCommitEffectBase &
    (
        | { kind: 'runtime-graph'; remediation: 'retry' | 'repair' }
        | {
              kind: 'external-effect';
              remediation: 'reconcile' | 'manual-repair';
              failureKind?: 'retention-capacity';
          }
    );

export type BatchWarningDetail = {
    kind: 'observer' | 'history' | 'external-effect';
    message: string;
    commandId?: string;
    pendingEffect?: PendingPostCommitEffect;
};

export type ExecuteAppActionBatchResult =
    | { status: 'committed'; actions: ExecutedBatchAction[] }
    | {
          status: 'committed-with-warning';
          actions: ExecutedBatchAction[];
          warning: string;
          warningDetails?: BatchWarningDetail[];
      }
    | { status: 'executed'; actions: ExecutedBatchAction[] }
    | {
          status: 'executed-with-warning';
          actions: ExecutedBatchAction[];
          warning: string;
          warningDetails?: BatchWarningDetail[];
      }
    | { status: 'no-op'; actions: [] }
    | { status: 'ambiguous'; reason: string; actions: [] }
    | {
          status: 'rejected' | 'conflicted' | 'cancelled' | 'failed';
          reason: string;
          actions: [];
          failureKind?: 'verification';
          /** `blocked`: transient runtime refusal; `reported`: handler already notified the user. */
          blocked?: true;
          reported?: true;
      };

export type ExecuteAppActionBatchOptions = ExecuteOptions & {
    /** Runtime-only preview authority for each concrete batch member. */
    deviceParameterRuntimeAuthority?: (
        action: AppAction
    ) => HandlerValidationContext['deviceParameterRuntimeAuthority'];
    /** Original history identities in replay execution order. */
    undoEntryIds?: readonly string[];
    authorizeFirstHandler?: () => string | null;
    commandEnvelopes?: readonly VersionedCommandEnvelope[];
    preExecutionValidation?: () => string | null;
    prepareValidation?: () => CommandBatchValidationPreparation;
    requireCompensation?: boolean;
    onProjectCommitPrepared?: (result: {
        status: 'committed';
        actions: readonly ExecutedBatchAction[];
        pendingEffects: readonly PendingPostCommitEffect[];
    }) => void;
    /**
     * Reports the caller's own action objects — never the canonical clones — in committed order, so
     * an observer that correlates a commit back to what it dispatched can do so by identity.
     */
    onCommitted?: (actions: readonly AppAction[]) => void;
    /** Some document state published, but the transaction is ambiguous. Runs before reconciliation. */
    onAmbiguousCommit?: () => void;
};

export type ExecuteAppActionBatch = (
    actions: readonly AppAction[],
    options?: ExecuteAppActionBatchOptions
) => Promise<ExecuteAppActionBatchResult>;

export type PreparedBatchAction = {
    action: AppAction;
    /** The action object `describe` received, for releasing a description execution never takes. */
    describedAction: AppAction;
    requestedAction: AppAction;
    afterAbort: HandlerAfterCommit | null;
    afterCommit: HandlerAfterCommit | null;
    afterAmbiguousCommit: HandlerAfterCommit | null;
    postCommitEffect: HandlerPostCommitEffect | null;
    commitValidation: HandlerCommitValidation | null;
    rebindDeviceHistory: HandlerValidationContext['rebindDeviceHistory'];
    requiresAbortCompensation: boolean;
    handler: ActionHandler;
    description: HandlerDescribeResult | null;
    envelope: VersionedCommandEnvelope;
    label: string;
};

export type CanonicalizedBatchAction = {
    action: AppAction;
    requestedAction: AppAction;
    applicationAssignedIds: VersionedCommandEnvelope['applicationAssignedIds'];
    handler: ActionHandler;
    suppliedEnvelope: VersionedCommandEnvelope | undefined;
};

export type AdmissionMaterializedBatchAction = {
    action: AppAction;
    handler: ActionHandler;
};

export type AutomergeStorageTransactionScope = <Result>(callback: () => Result) => Result;

export class AppActionBatchCancelledError extends Error {
    constructor() {
        super('Batch execution authority was revoked');
        this.name = 'AppActionBatchCancelledError';
    }
}

export class AppActionBatchApprovalError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'AppActionBatchApprovalError';
    }
}

export type BatchLogger = Pick<typeof logger, 'error'>;

export type ReadyCommandBatchValidation = Extract<CommandBatchValidationPreparation, { status: 'ready' }>;

export type PreparedExecutionValidation = Extract<
    ReturnType<ReadyCommandBatchValidation['prepareExecution']>,
    { status: 'ready' }
>['validation'];

export type BatchPostconditions = Extract<
    ReturnType<PreparedExecutionValidation['preparePostconditions']>,
    { status: 'ready' }
>['postconditions'];

export type BatchStorageValue = {
    validation: PreparedExecutionValidation | undefined;
    execution: Promise<PreparedBatchAction[]>;
};

export type BatchStorageTransaction = ReturnType<typeof runWithAutomergeStorageTransaction<BatchStorageValue>>;

export type ReturnedBatchStorageTransaction = Extract<BatchStorageTransaction, { status: 'returned' }>;

export function createExecutedBatchAction(prepared: PreparedBatchAction): ExecutedBatchAction {
    let compensation: NonNullable<VersionedCommandReceipt['compensation']> = {
        available: false,
        strategy: 'none',
    };
    if (prepared.handler.undoable && prepared.description?.inverseAction) {
        compensation = { available: true, strategy: 'inverse' };
    } else if (prepared.afterAbort || prepared.description?.inverseAction) {
        compensation = { available: false, strategy: 'abort-only' };
    }
    return {
        action: prepared.action,
        label: prepared.label,
        receipt: createVersionedCommandReceipt({
            envelope: prepared.envelope,
            compensation,
        }),
    };
}
