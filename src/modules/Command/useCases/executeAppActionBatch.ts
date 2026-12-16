import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import {
    AutomergeStorageWriteConflictError,
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
    runWithAutomergeStorageTransaction,
    waitForAutomergeSnapshotTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    type ActionHandler,
    type AppAction,
    type ExecuteOptions,
    type HandlerAfterCommit,
    type HandlerDescribeResult,
    type HandlerCommitValidation,
    type HandlerExecutionResult,
    type HandlerPostCommitEffect,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import { AppActionBlockedError, AppActionConflictError } from '../errors/AppActionExecutionError';
import { undoEntryStoresCommandIdByActionType } from '../models/UndoEntryCommandIdPolicy';
import { type VersionedCommandEnvelope, type VersionedCommandReceipt } from '../models/VersionedCommandEnvelope';
import {
    registerActionReplayCapabilities,
    revokeActionReplayCapability,
    runActionHistoryStaging,
} from '../stores/actionReplayCapabilities';

import { actionHistoryMetadataPort, type ActionHistoryMetadata } from './actionHistoryMetadataPort';
import { appendAbortFailures } from './appendAbortFailures';
import { bindCanonicalRedoAction } from './bindCanonicalRedoAction';
import { captureDeviceHistoryRebind } from './captureDeviceHistoryRebind';
import { captureRecordedRedoContext } from './captureRecordedRedoContext';
import {
    type CommandBatchPostconditionValidation,
    type CommandBatchValidationPreparation,
} from './commandBatchValidation';
import { commitRedoInverseCapture } from './commitRedoInverseCapture';
import { commitUndoEntries } from './commitUndoEntries';
import { compensateAbortedActions } from './compensateAbortedActions';
import { createExecutionCommandEnvelope } from './createExecutionCommandEnvelope';
import { createUndoEntry } from './createUndoEntry';
import { createVersionedCommandReceipt } from './createVersionedCommandReceipt';
import { describeCommandConflict } from './describeCommandConflict';
import { findSingletonBatchAction } from './findSingletonBatchAction';
import { getCommandHandler } from './getCommandHandler';
import { getProjectMutationAdmissionFailure } from './getProjectMutationAdmissionFailure';
import { getVersionedCommandArgumentsDigest } from './getVersionedCommandArgumentsDigest';
import { PROJECT_REPAIR_REQUIRED_MESSAGE } from './isProjectMutationAllowed';
import { recordAction } from './macro/recording/recordAction';
import { materializeCommandApplicationIds } from './materializeCommandApplicationIds';
import { materializeCommandHandlerArguments } from './materializeCommandHandlerArguments';
import { productionBriefAdmissionPort } from './productionBriefAdmissionPort';
import { recordedHistoryExecutionContext } from './recordedHistoryExecutionContext';
import { registerHandlerCommitValidation } from './registerHandlerCommitValidation';
import { rollbackAbortedActions } from './rollbackAbortedActions';
import { traceAppAction } from './traceAppAction';

type ExecutedBatchAction = {
    action: AppAction;
    label: string;
    receipt?: VersionedCommandReceipt;
};

type PendingPostCommitEffectBase = {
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

type BatchWarningDetail = {
    kind: 'observer' | 'history' | 'external-effect';
    message: string;
    commandId?: string;
    pendingEffect?: PendingPostCommitEffect;
};

type ExecuteAppActionBatchResult =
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
          /** With `conflicted`: a handler refused for a transient runtime state, not a diverged document (`AppActionBlockedError`). */
          blocked?: true;
      };

type ExecuteAppActionBatchOptions = ExecuteOptions & {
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

type ExecuteAppActionBatch = (
    actions: readonly AppAction[],
    options?: ExecuteAppActionBatchOptions
) => Promise<ExecuteAppActionBatchResult>;

type PreparedBatchAction = {
    action: AppAction;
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

type CanonicalizedBatchAction = {
    action: AppAction;
    requestedAction: AppAction;
    applicationAssignedIds: VersionedCommandEnvelope['applicationAssignedIds'];
    handler: ActionHandler;
    suppliedEnvelope: VersionedCommandEnvelope | undefined;
};

type AdmissionMaterializedBatchAction = {
    action: AppAction;
    handler: ActionHandler;
};

type AutomergeStorageTransactionScope = <Result>(callback: () => Result) => Result;

class AppActionBatchCancelledError extends Error {
    constructor() {
        super('Batch execution authority was revoked');
        this.name = 'AppActionBatchCancelledError';
    }
}

class AppActionBatchApprovalError extends Error {
    constructor(reason: string) {
        super(reason);
        this.name = 'AppActionBatchApprovalError';
    }
}

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getPendingPostCommitEffect(
    prepared: PreparedBatchAction,
    error: unknown,
    canReconcile: boolean
): PendingPostCommitEffect {
    const declared = isRecord(error) && isRecord(error.pendingEffect) ? error.pendingEffect : null;
    if (
        declared?.kind === 'runtime-graph' &&
        declared.state === 'pending' &&
        typeof declared.reason === 'string' &&
        declared.reason.trim().length > 0 &&
        (declared.remediation === 'retry' || declared.remediation === 'repair')
    ) {
        return {
            commandId: prepared.envelope.commandId,
            kind: declared.kind,
            operation: prepared.action.type,
            reason: declared.reason,
            remediation: declared.remediation,
            state: declared.state,
        };
    }
    if (
        declared?.kind === 'external-effect' &&
        declared.state === 'pending' &&
        typeof declared.reason === 'string' &&
        declared.reason.trim().length > 0 &&
        (declared.remediation === 'reconcile' || declared.remediation === 'manual-repair')
    ) {
        const failureKind =
            isRecord(error) && error.failureKind === 'retention-capacity' ? error.failureKind : undefined;
        return {
            commandId: prepared.envelope.commandId,
            kind: declared.kind,
            operation: prepared.action.type,
            reason: declared.reason,
            remediation: declared.remediation,
            state: declared.state,
            ...(failureKind ? { failureKind } : {}),
        };
    }
    if (prepared.postCommitEffect?.kind === 'runtime-graph') {
        return {
            commandId: prepared.envelope.commandId,
            kind: 'runtime-graph',
            operation: prepared.action.type,
            reason: failureReason(error),
            remediation: prepared.postCommitEffect.remediation,
            state: 'pending',
        };
    }
    if (prepared.postCommitEffect?.kind === 'external-effect') {
        return {
            commandId: prepared.envelope.commandId,
            kind: 'external-effect',
            operation: prepared.action.type,
            reason: failureReason(error),
            remediation: prepared.postCommitEffect.remediation,
            state: 'pending',
        };
    }
    return {
        commandId: prepared.envelope.commandId,
        kind: 'external-effect',
        operation: prepared.action.type,
        reason: failureReason(error),
        remediation: canReconcile ? 'reconcile' : 'manual-repair',
        state: 'pending',
    };
}

function getPreparedPendingPostCommitEffect(prepared: PreparedBatchAction): PendingPostCommitEffect {
    const base = {
        commandId: prepared.envelope.commandId,
        operation: prepared.action.type,
        reason: 'Post-commit effect has not completed',
        state: 'pending' as const,
    };
    if (prepared.postCommitEffect?.kind === 'runtime-graph') {
        return { ...base, kind: 'runtime-graph', remediation: prepared.postCommitEffect.remediation };
    }
    return {
        ...base,
        kind: 'external-effect',
        remediation:
            prepared.postCommitEffect?.remediation ?? (prepared.afterAmbiguousCommit ? 'reconcile' : 'manual-repair'),
    };
}

function createExecutedBatchAction(prepared: PreparedBatchAction): ExecutedBatchAction {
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

function assertExecutionAuthorized(shouldExecute: ExecuteOptions['shouldExecute'] | undefined): void {
    if (shouldExecute && !shouldExecute()) {
        throw new AppActionBatchCancelledError();
    }
}

async function executeRuntimeAction(
    prepared: PreparedBatchAction,
    source: ExecuteOptions['source'] | undefined,
    shouldExecute: ExecuteOptions['shouldExecute'] | undefined,
    authorizeFirstHandler: (() => string | null) | undefined,
    signal: AbortSignal | undefined,
    onDeferredEffectAttempt: ExecuteOptions['onDeferredEffectAttempt'] | undefined,
    workOwner: ExecuteOptions['workOwner'] | undefined
): Promise<ExecuteAppActionBatchResult> {
    try {
        assertExecutionAuthorized(shouldExecute);
        if (prepared.handler.isNoop?.(prepared.action)) {
            return { status: 'no-op', actions: [] };
        }
        const approvalFailure = authorizeFirstHandler?.() ?? null;
        if (approvalFailure) {
            return { status: 'rejected', reason: approvalFailure, actions: [] };
        }
        traceAppAction(prepared.action.type, source ?? 'manual');
        const result: HandlerExecutionResult | void = await prepared.handler.execute(prepared.action, {
            actions: [prepared.action],
            actionIndex: 0,
            signal,
            onDeferredEffectAttempt,
            workOwner,
        });
        result?.commitValidation?.release();
        if (result?.status === 'no-write') {
            return { status: 'no-op', actions: [] };
        }
        if (result?.status === 'conflict') {
            return {
                status: 'conflicted',
                reason: `Action conflicts with current project state: ${prepared.action.type}`,
                actions: [],
            };
        }

        const actions = [createExecutedBatchAction(prepared)];
        if (!result?.afterRuntimeExecution) {
            return { status: 'executed', actions };
        }

        try {
            await result.afterRuntimeExecution();
            return { status: 'executed', actions };
        } catch (effectError) {
            const warning = `${prepared.action.type} follow-up effect failed: ${failureReason(effectError)}`;
            return {
                status: 'executed-with-warning',
                actions,
                warning,
                warningDetails: [{ kind: 'external-effect', message: warning, commandId: prepared.envelope.commandId }],
            };
        }
    } catch (error) {
        if (error instanceof AppActionBatchCancelledError) {
            return { status: 'cancelled', reason: error.message, actions: [] };
        }
        logger.error(new Error('Runtime action handler failed', { cause: error }));
        return { status: 'failed', reason: failureReason(error), actions: [] };
    }
}

async function reconcileAmbiguousRuntime(actions: readonly PreparedBatchAction[]): Promise<string | null> {
    const failures: string[] = [];
    for (const action of actions) {
        if (!action.afterAmbiguousCommit) {
            continue;
        }
        try {
            await action.afterAmbiguousCommit();
        } catch (error) {
            failures.push(`${action.action.type}: ${failureReason(error)}`);
        }
    }
    return failures.length > 0 ? `runtime reconciliation failed: ${failures.join('; ')}` : null;
}

async function executePreparedBatch(
    preparedActions: readonly PreparedBatchAction[],
    scope: AutomergeStorageTransactionScope,
    attemptedActions: PreparedBatchAction[],
    shouldExecute: ExecuteOptions['shouldExecute'] | undefined,
    authorizeFirstHandler: (() => string | null) | undefined,
    signal: AbortSignal | undefined,
    onDeferredEffectAttempt: ExecuteOptions['onDeferredEffectAttempt'] | undefined,
    workOwner: ExecuteOptions['workOwner'] | undefined,
    undoEntryIds: readonly string[] | undefined
): Promise<PreparedBatchAction[]> {
    const executedActions: PreparedBatchAction[] = [];
    const replayContext = recordedHistoryExecutionContext(undoEntryIds);
    let approvalConsumed = false;
    try {
        for (const [actionIndex, prepared] of preparedActions.entries()) {
            assertExecutionAuthorized(shouldExecute);
            if (prepared.handler.isNoop?.(prepared.action)) {
                continue;
            }
            if (!approvalConsumed) {
                const approvalFailure = authorizeFirstHandler?.() ?? null;
                if (approvalFailure) {
                    throw new AppActionBatchApprovalError(approvalFailure);
                }
                approvalConsumed = true;
            }
            prepared.afterAbort = prepared.handler.prepareAbort?.(prepared.action) ?? null;
            attemptedActions.push(prepared);
            const result: HandlerExecutionResult | void = await scope(() =>
                prepared.handler.execute(prepared.action, {
                    ...replayContext,
                    actions: preparedActions.map((candidate) => candidate.action),
                    actionIndex,
                    undoEntryId: undoEntryIds?.[actionIndex] ?? prepared.envelope.commandId,
                    rebindDeviceHistory: prepared.rebindDeviceHistory,
                    signal,
                    onDeferredEffectAttempt,
                    workOwner,
                })
            );
            prepared.commitValidation = result?.commitValidation ?? null;
            if (result?.status === 'no-write' || result?.status === 'conflict') {
                attemptedActions.pop();
                throw handlerRefusalError(prepared.action.type, result);
            }
            prepared.afterCommit = result?.afterCommit ?? null;
            prepared.afterAmbiguousCommit = result?.afterAmbiguousCommit ?? null;
            prepared.postCommitEffect = result?.postCommitEffect ?? null;
            executedActions.push(prepared);
        }
        assertExecutionAuthorized(shouldExecute);
        return executedActions;
    } finally {
        for (const prepared of preparedActions) {
            prepared.commitValidation?.release();
        }
    }
}

/** A handler refusal is a blocked conflict only when the handler said it reflects transient runtime state. */
function handlerRefusalError(actionType: string, result: HandlerExecutionResult): AppActionConflictError {
    if (result.blocked === true) {
        return new AppActionBlockedError(actionType, result.reason);
    }
    return new AppActionConflictError(actionType, result.reason);
}

/** A conflict keeps `blocked` only when a handler refused for a transient runtime state. */
function conflictedBatchResult(error: unknown, reason: string): ExecuteAppActionBatchResult {
    if (error instanceof AppActionBlockedError) {
        return { status: 'conflicted', reason, actions: [], blocked: true };
    }
    return { status: 'conflicted', reason, actions: [] };
}

function rollbackAttemptedBatch(
    attemptedActions: readonly PreparedBatchAction[],
    scope: AutomergeStorageTransactionScope
): Promise<string | null> {
    return rollbackAbortedActions(
        attemptedActions.map((prepared) => ({ actionType: prepared.action.type, rollback: prepared.afterAbort })),
        scope
    );
}

function compensateAttemptedBatch(
    attemptedActions: readonly PreparedBatchAction[],
    scope: AutomergeStorageTransactionScope
): Promise<string | null> {
    return compensateAbortedActions(
        attemptedActions.map((prepared) => ({
            actionType: prepared.action.type,
            requiresAbortCompensation: prepared.requiresAbortCompensation,
            inverseAction: prepared.description?.inverseAction,
            commandId: prepared.envelope.commandId,
            groupId: prepared.envelope.groupId,
        })),
        scope
    );
}

function prepareBatchHistoryMetadata(
    preparedActions: readonly PreparedBatchAction[],
    options: ExecuteOptions | undefined
): ReadonlyMap<string, ActionHistoryMetadata> {
    const entries = new Map<string, ActionHistoryMetadata>();
    for (const { action, description, envelope, handler, label } of preparedActions) {
        if (options?.skipUndo || !handler.undoable || description === null) {
            continue;
        }
        const groupId = handler.batchExecution === 'singleton' ? undefined : options?.groupId;
        entries.set(envelope.commandId, {
            id: envelope.commandId,
            label,
            actionKind: action.type,
            source: options?.source ?? 'manual',
            timestamp: envelope.issuedAt,
            groupId,
            groupLabel: groupId ? options?.groupLabel : undefined,
            reverted: false,
        });
    }
    return entries;
}

function isRoutingEditTargetingTrack(action: AppAction, trackId: string): boolean {
    return (
        (action.type === 'setTrackOutput' ||
            action.type === 'addSend' ||
            action.type === 'removeSend' ||
            action.type === 'setSend') &&
        action.payload.trackId === trackId
    );
}

function resolveRestoreTrackBatchSiblings(
    inverseAction: Extract<AppAction, { type: 'restoreTrack' }>,
    preparedIndex: number,
    historyActions: readonly PreparedBatchAction[],
    batchRestoreTracks: ReadonlyArray<{ trackId: string; trackIndex: number }>
): Array<{ trackId: string; trackIndex: number }> {
    const patches = inverseAction.payload.routingPatches;
    return batchRestoreTracks.filter((candidate) => {
        if (candidate.trackId === inverseAction.payload.trackId) {
            return true;
        }
        if (!patches.some((patch) => patch.trackId === candidate.trackId)) {
            return true;
        }
        const siblingIndex = historyActions.findIndex(
            (other, index) =>
                index > preparedIndex &&
                other.description?.inverseAction?.type === 'restoreTrack' &&
                other.description.inverseAction.payload.trackId === candidate.trackId
        );
        if (siblingIndex === -1) {
            return true;
        }
        return !historyActions
            .slice(preparedIndex + 1, siblingIndex)
            .some((intervening) => isRoutingEditTargetingTrack(intervening.action, candidate.trackId));
    });
}

function withBatchRestoreTracks(
    inverseAction: AppAction | null,
    options: {
        readonly historyGroupId: string | undefined;
        readonly stableHistoryGroupId: string | undefined;
        readonly preparedIndex: number;
        readonly historyActions: readonly PreparedBatchAction[];
        readonly batchRestoreTracks: ReadonlyArray<{ trackId: string; trackIndex: number }>;
    }
): AppAction | null {
    const { historyGroupId, stableHistoryGroupId, preparedIndex, historyActions, batchRestoreTracks } = options;
    if (
        inverseAction?.type !== 'restoreTrack' ||
        historyGroupId !== stableHistoryGroupId ||
        batchRestoreTracks.length <= 1
    ) {
        return inverseAction;
    }
    const filteredBatchRestoreTracks = resolveRestoreTrackBatchSiblings(
        inverseAction,
        preparedIndex,
        historyActions,
        batchRestoreTracks
    );
    if (filteredBatchRestoreTracks.length <= 1) {
        return inverseAction;
    }
    return {
        ...inverseAction,
        payload: {
            ...inverseAction.payload,
            batchRestoreTracks: filteredBatchRestoreTracks,
        },
    };
}

function recordCommittedBatch(
    preparedActions: readonly PreparedBatchAction[],
    options: ExecuteOptions | undefined,
    metadataByCommandId: ReadonlyMap<string, ActionHistoryMetadata>,
    evictedEntryIds: readonly string[]
): void {
    if (!options?.skipMacroRecording) {
        for (const { action } of preparedActions) {
            recordAction(action);
        }
    }
    const historyActions = preparedActions.filter(
        ({ description, handler }) => !options?.skipUndo && handler.undoable && description !== null
    );
    const historyGroupIds = historyActions.map(({ handler }) =>
        handler.batchExecution === 'singleton' ? undefined : options?.groupId
    );
    const firstHistoryGroupId = historyGroupIds[0];
    let stableHistoryGroupId: string | undefined;
    if (
        historyActions.length > 1 &&
        firstHistoryGroupId !== undefined &&
        historyGroupIds.every((groupId) => groupId === firstHistoryGroupId)
    ) {
        stableHistoryGroupId = firstHistoryGroupId;
    }
    const batchRestoreTracks: Array<{ trackId: string; trackIndex: number }> = [];
    const batchRestoreDevices: Array<{ trackId: string; deviceId: string; deviceIndex: number }> = [];
    for (const prepared of stableHistoryGroupId ? historyActions : []) {
        const inverseAction = prepared.description?.inverseAction;
        if (
            inverseAction?.type === 'restoreTrack' &&
            !batchRestoreTracks.some((candidate) => candidate.trackId === inverseAction.payload.trackId)
        ) {
            batchRestoreTracks.push({
                trackId: inverseAction.payload.trackId,
                trackIndex: inverseAction.payload.trackIndex,
            });
        }
        if (
            inverseAction?.type === 'restoreDevice' &&
            !batchRestoreDevices.some((candidate) => candidate.deviceId === inverseAction.payload.deviceSnapshot.id)
        ) {
            batchRestoreDevices.push({
                trackId: inverseAction.payload.trackId,
                deviceId: inverseAction.payload.deviceSnapshot.id,
                deviceIndex: inverseAction.payload.deviceIndex,
            });
        }
    }
    const historyUnit: Array<{
        metadata: ActionHistoryMetadata;
        inverseAction: AppAction | null;
        undoEntry: ReturnType<typeof createUndoEntry>;
    }> = [];
    for (const [preparedIndex, prepared] of historyActions.entries()) {
        const { action, description, envelope, handler } = prepared;
        if (!description) {
            throw new Error(`Missing history description for ${action.type}`);
        }

        const entryId = envelope.commandId;
        const historyGroupId = handler.batchExecution === 'singleton' ? undefined : options?.groupId;
        let inverseAction = withBatchRestoreTracks(description.inverseAction ?? null, {
            historyGroupId,
            stableHistoryGroupId,
            preparedIndex,
            historyActions,
            batchRestoreTracks,
        });
        if (inverseAction?.type === 'restoreDevice' && historyGroupId === stableHistoryGroupId) {
            const restoreDeviceTrackId = inverseAction.payload.trackId;
            const siblingDevices = batchRestoreDevices.filter(
                (candidate) => candidate.trackId === restoreDeviceTrackId
            );
            if (siblingDevices.length > 1) {
                inverseAction = {
                    ...inverseAction,
                    payload: {
                        ...inverseAction.payload,
                        batchRestoreDevices: siblingDevices,
                    },
                };
            }
        }
        const historyGroupLabel = historyGroupId ? options?.groupLabel : undefined;
        const metadata = metadataByCommandId.get(entryId);
        if (!metadata) {
            throw new Error(`Missing staged history metadata for ${action.type}`);
        }
        const undoEntry = createUndoEntry(
            description.label,
            action,
            inverseAction,
            options?.source ?? 'manual',
            description.redoAction,
            undoEntryStoresCommandIdByActionType[action.type] ? envelope.commandId : undefined
        );
        if (historyGroupId) {
            undoEntry.groupId = historyGroupId;
            undoEntry.groupLabel = historyGroupLabel;
        }
        historyUnit.push({ metadata, inverseAction, undoEntry });
    }
    if (historyUnit.length === 0) {
        return;
    }

    registerActionReplayCapabilities(
        historyUnit.flatMap(({ metadata, inverseAction }) =>
            inverseAction ? [{ entryId: metadata.id, inverseAction, metadata }] : []
        )
    );
    commitUndoEntries(historyUnit.map(({ undoEntry }) => undoEntry));
    for (const evictedEntryId of evictedEntryIds) {
        revokeActionReplayCapability(evictedEntryId);
    }
}

export const executeAppActionBatch: ExecuteAppActionBatch = inject({ logger })(
    ({ logger }) =>
        async function executeAppActionBatch(
            actions: readonly AppAction[],
            options?: ExecuteAppActionBatchOptions
        ): Promise<ExecuteAppActionBatchResult> {
            const { signal, undoEntryIds } = options ?? {};
            const recordedRedos = new Map<AppAction, HandlerValidationContext['recordedRedo']>();
            if (options?.skipUndo) {
                for (const action of actions) {
                    const replay = captureRecordedRedoContext(action);
                    if (replay) {
                        recordedRedos.set(action, replay);
                    }
                }
            }
            if (actions.length === 0) {
                return { status: 'no-op', actions: [] };
            }
            if (options?.commandEnvelopes && options.commandEnvelopes.length !== actions.length) {
                return {
                    status: 'rejected',
                    reason: 'Command envelope count does not match action count',
                    actions: [],
                };
            }

            const admissionMaterializedActions: Array<AdmissionMaterializedBatchAction | undefined> = [];
            for (const [actionIndex, action] of actions.entries()) {
                const handler = getCommandHandler(action);
                if (handler?.materializeCommandArgumentsAt !== 'admission') {
                    admissionMaterializedActions.push(undefined);
                    continue;
                }
                try {
                    admissionMaterializedActions.push({
                        action: materializeCommandHandlerArguments(action, handler, {
                            actions,
                            preparedPrefix: actions
                                .slice(0, actionIndex)
                                .map((prior, index) => admissionMaterializedActions[index]?.action ?? prior),
                            actionIndex,
                            ...(undoEntryIds?.[actionIndex] !== undefined
                                ? { undoEntryId: undoEntryIds[actionIndex] }
                                : {}),
                            ...(recordedRedos.get(action) !== undefined
                                ? { recordedRedo: recordedRedos.get(action) }
                                : {}),
                        }),
                        handler,
                    });
                } catch (error) {
                    return {
                        status: 'rejected',
                        reason: `Could not preflight ${action.type}: ${failureReason(error)}`,
                        actions: [],
                    };
                }
            }

            await waitForAutomergeSnapshotTransaction(options?.snapshotTransaction);
            try {
                const preExecutionFailure = options?.preExecutionValidation?.() ?? null;
                if (preExecutionFailure) {
                    return { status: 'conflicted', reason: preExecutionFailure, actions: [] };
                }
            } catch (error) {
                return {
                    status: 'rejected',
                    reason: `Command batch validation failed: ${failureReason(error)}`,
                    actions: [],
                };
            }
            let batchValidation: Extract<CommandBatchValidationPreparation, { status: 'ready' }> | null;
            try {
                const preparedValidation = options?.prepareValidation?.();
                if (preparedValidation?.status === 'rejected') {
                    return { status: 'rejected', reason: preparedValidation.reason, actions: [] };
                }
                batchValidation = preparedValidation ?? null;
            } catch (error) {
                return {
                    status: 'rejected',
                    reason: `Command batch preflight failed: ${failureReason(error)}`,
                    actions: [],
                };
            }
            if (options?.shouldExecute && !options.shouldExecute()) {
                return { status: 'cancelled', reason: 'Batch execution authority was revoked', actions: [] };
            }
            if (options?.commandEnvelopes && options.commandEnvelopes.length !== actions.length) {
                return {
                    status: 'rejected',
                    reason: 'Command envelope count does not match the action batch',
                    actions: [],
                };
            }
            // Canonicalization draws session-wide application defaults — the next track colour
            // leaves the shared palette here — so a batch the production brief already refuses is
            // turned away on its requested actions, before the loop can spend any of them.
            if (!productionBriefAdmissionPort.capture(actions).allowsCurrent()) {
                return {
                    status: 'conflicted',
                    reason: 'Action batch conflicts with locked production intent',
                    actions: [],
                };
            }
            const canonicalizedActions: CanonicalizedBatchAction[] = [];
            for (const [index, requestedAction] of actions.entries()) {
                const suppliedEnvelope = options?.commandEnvelopes?.[index];
                const admissionMaterialized = admissionMaterializedActions[index];
                const capturedAction = admissionMaterialized?.action ?? requestedAction;
                const materialized = suppliedEnvelope
                    ? { action: capturedAction, applicationAssignedIds: suppliedEnvelope.applicationAssignedIds }
                    : materializeCommandApplicationIds(capturedAction);
                let action = materialized.action;
                const handler = admissionMaterialized?.handler ?? getCommandHandler(action);
                if (!handler) {
                    return {
                        status: 'rejected',
                        reason: `No registered handler for action: ${action.type}`,
                        actions: [],
                    };
                }
                try {
                    if (!admissionMaterialized) {
                        action = materializeCommandHandlerArguments(action, handler, {
                            actions,
                            preparedPrefix: canonicalizedActions.map((prior) => prior.action),
                            actionIndex: index,
                            ...(options?.undoEntryIds?.[index] !== undefined
                                ? { undoEntryId: options.undoEntryIds[index] }
                                : {}),
                            ...(recordedRedos.get(requestedAction) !== undefined
                                ? { recordedRedo: recordedRedos.get(requestedAction) }
                                : {}),
                        });
                    }
                    if (
                        suppliedEnvelope &&
                        (suppliedEnvelope.operation !== action.type ||
                            suppliedEnvelope.groupId !== options.groupId ||
                            suppliedEnvelope.argumentsDigest !==
                                getVersionedCommandArgumentsDigest({
                                    operation: action.type,
                                    arguments: action.payload ?? {},
                                }))
                    ) {
                        return {
                            status: 'rejected',
                            reason: `Command envelope does not match action ${action.type}`,
                            actions: [],
                        };
                    }
                } catch (error) {
                    return {
                        status: 'rejected',
                        reason: `Could not preflight ${action.type}: ${failureReason(error)}`,
                        actions: [],
                    };
                }
                bindCanonicalRedoAction(requestedAction, action, recordedRedos.get(requestedAction));
                canonicalizedActions.push({
                    action,
                    requestedAction,
                    applicationAssignedIds: materialized.applicationAssignedIds,
                    handler,
                    suppliedEnvelope,
                });
            }

            const canonicalActions = canonicalizedActions.map((candidate) => candidate.action);
            const productionBriefAdmission = productionBriefAdmissionPort.capture(canonicalActions);
            if (!productionBriefAdmission.allowsCurrent()) {
                return {
                    status: 'conflicted',
                    reason: 'Action batch conflicts with locked production intent',
                    actions: [],
                };
            }

            const preparedActions: PreparedBatchAction[] = [];
            for (const [index, canonicalized] of canonicalizedActions.entries()) {
                const { applicationAssignedIds, handler, suppliedEnvelope } = canonicalized;
                const action = canonicalized.action;
                let description: HandlerDescribeResult | null;
                try {
                    description = null;
                    if (handler.undoable || handler.executionKind === 'runtime') {
                        let context: HandlerValidationContext = {
                            actions: canonicalActions,
                            actionIndex: index,
                            signal,
                        };
                        const recordedRedo = recordedRedos.get(canonicalized.requestedAction);
                        if (recordedRedo) {
                            context = { ...context, recordedRedo };
                        }
                        description = handler.describe(action, context);
                    }
                } catch (error) {
                    return {
                        status: 'rejected',
                        reason: `Could not preflight ${action.type}: ${failureReason(error)}`,
                        actions: [],
                    };
                }
                if (
                    options?.requireCompensation &&
                    handler.executionKind !== 'runtime' &&
                    !description?.inverseAction &&
                    !handler.isNoop?.(action)
                ) {
                    return {
                        status: 'rejected',
                        reason: `Action is not compensable inside an atomic batch: ${action.type}`,
                        actions: [],
                    };
                }
                if (options?.requireCompensation && description?.inverseAction) {
                    const inverseHandler = getCommandHandler(description.inverseAction);
                    const compensationActions = [...canonicalActions.slice(0, index + 1), description.inverseAction];
                    if (
                        !inverseHandler?.validate ||
                        inverseHandler.batchRestriction === 'missing-validation' ||
                        inverseHandler.canReapplyAfterDivergence?.(description.inverseAction, {
                            actions: compensationActions,
                            actionIndex: compensationActions.length - 1,
                            signal: options?.signal,
                        }) !== true
                    ) {
                        return {
                            status: 'rejected',
                            reason: `Action compensation is not guarded inside an atomic batch: ${action.type}`,
                            actions: [],
                        };
                    }
                }
                const command = suppliedEnvelope
                    ? { action, envelope: suppliedEnvelope }
                    : createExecutionCommandEnvelope({
                          action,
                          applicationAssignedIds,
                          expectedEffect: description?.label ?? action.type,
                          options,
                      });
                preparedActions.push({
                    action: command.action,
                    requestedAction: canonicalized.requestedAction,
                    afterAbort: null,
                    afterCommit: null,
                    afterAmbiguousCommit: null,
                    postCommitEffect: null,
                    commitValidation: null,
                    rebindDeviceHistory: captureDeviceHistoryRebind(
                        canonicalized.requestedAction,
                        undoEntryIds?.[index]
                    ),
                    requiresAbortCompensation: handler.requiresAbortCompensation ?? true,
                    handler,
                    description,
                    envelope: command.envelope,
                    label: description?.label ?? action.type,
                });
            }

            if (preparedActions.length === 0) {
                return { status: 'no-op', actions: [] };
            }

            const singletonAction = findSingletonBatchAction(preparedActions.map((prepared) => prepared.action));
            if (singletonAction) {
                return {
                    status: 'rejected',
                    reason: `Action must execute as a singleton batch: ${singletonAction.type}`,
                    actions: [],
                };
            }

            const runtimeActions = preparedActions.filter((prepared) => prepared.handler.executionKind === 'runtime');
            if (runtimeActions.length > 0 && preparedActions.length !== 1) {
                return {
                    status: 'rejected',
                    reason: 'Runtime actions must execute as singleton batches',
                    actions: [],
                };
            }
            const runtimeAction = runtimeActions[0];
            if (runtimeAction) {
                if (
                    runtimeAction.handler.validate &&
                    !runtimeAction.handler.validate(runtimeAction.action, {
                        actions: [runtimeAction.action],
                        actionIndex: 0,
                        signal: options?.signal,
                    })
                ) {
                    return {
                        status: 'conflicted',
                        reason: `Action conflicts with current project state: ${runtimeAction.action.type}`,
                        actions: [],
                    };
                }
                return executeRuntimeAction(
                    runtimeAction,
                    options?.source,
                    options?.shouldExecute,
                    options?.authorizeFirstHandler,
                    options?.signal,
                    options?.onDeferredEffectAttempt,
                    options?.workOwner
                );
            }

            if (getProjectMutationAdmissionFailure()) {
                return {
                    status: 'conflicted',
                    reason: PROJECT_REPAIR_REQUIRED_MESSAGE,
                    actions: [],
                };
            }

            const validationActions = preparedActions.map((prepared) => prepared.action);
            for (const [actionIndex, prepared] of preparedActions.entries()) {
                const validationContext: HandlerValidationContext = {
                    actions: validationActions,
                    actionIndex,
                    signal: options?.signal,
                    // Only the undo and redo replays pass the history identities of the steps they replay.
                    replaysRecordedHistory: options?.undoEntryIds !== undefined,
                };
                if (prepared.handler.validate && !prepared.handler.validate(prepared.action, validationContext)) {
                    return {
                        status: 'conflicted',
                        reason: describeCommandConflict(
                            prepared.action.type,
                            prepared.handler.validationRefusalReason?.(prepared.action, validationContext)
                        ),
                        actions: [],
                    };
                }
            }

            for (const prepared of preparedActions) {
                traceAppAction(prepared.action.type, options?.source ?? 'manual');
            }

            const attemptedActions: PreparedBatchAction[] = [];
            const storageTransaction = runWithAutomergeStorageTransaction(
                options?.snapshotTransaction,
                (scope) => {
                    const executionValidation = scope(() => batchValidation?.prepareExecution());
                    if (executionValidation?.status === 'rejected') {
                        throw new AutomergeStorageTransactionValidationError(executionValidation.reason);
                    }
                    return {
                        validation: executionValidation?.validation,
                        execution: executePreparedBatch(
                            preparedActions,
                            scope,
                            attemptedActions,
                            options?.shouldExecute,
                            options?.authorizeFirstHandler,
                            signal,
                            options?.onDeferredEffectAttempt,
                            options?.workOwner,
                            undoEntryIds
                        ),
                    };
                },
                { message: options?.groupLabel ?? `Execute ${String(preparedActions.length)} actions` }
            );
            storageTransaction.validateCommit(getProjectMutationAdmissionFailure);
            storageTransaction.validateCommit(() =>
                productionBriefAdmission.allowsCurrent() ? null : 'Action batch conflicts with locked production intent'
            );
            if (storageTransaction.status === 'threw') {
                storageTransaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: validationActions });
                const reason = failureReason(storageTransaction.error);
                logger.error(
                    new Error('Action batch rejected before asynchronous execution', {
                        cause: storageTransaction.error,
                    })
                );
                if (storageTransaction.error instanceof AutomergeStorageWriteConflictError) {
                    return { status: 'conflicted', reason, actions: [] };
                }
                if (storageTransaction.error instanceof AutomergeStorageTransactionValidationError) {
                    return { status: 'conflicted', reason, actions: [], failureKind: 'verification' };
                }
                return { status: 'failed', reason, actions: [] };
            }

            let executedActions: PreparedBatchAction[];
            try {
                executedActions = await storageTransaction.value.execution;
            } catch (error) {
                const compensationFailure = await compensateAttemptedBatch(attemptedActions, storageTransaction.scope);
                const rollbackFailure = await rollbackAttemptedBatch(attemptedActions, storageTransaction.scope);
                storageTransaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: validationActions });
                const baseReason = failureReason(error);
                const reason = appendAbortFailures(baseReason, compensationFailure, rollbackFailure);
                logger.error(new Error('Action batch handler failed', { cause: error }));
                if (error instanceof AppActionBatchCancelledError && !compensationFailure && !rollbackFailure) {
                    return { status: 'cancelled', reason: error.message, actions: [] };
                }
                if (
                    (error instanceof AppActionConflictError || error instanceof AutomergeStorageWriteConflictError) &&
                    !compensationFailure &&
                    !rollbackFailure
                ) {
                    return conflictedBatchResult(error, reason);
                }
                if (error instanceof AppActionBatchApprovalError && !compensationFailure && !rollbackFailure) {
                    return { status: 'rejected', reason, actions: [] };
                }
                return { status: 'failed', reason, actions: [] };
            }

            if (executedActions.length === 0) {
                storageTransaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: validationActions });
                return { status: 'no-op', actions: [] };
            }

            let postconditions: CommandBatchPostconditionValidation | undefined;
            try {
                const preparedPostconditions = storageTransaction.scope(() =>
                    storageTransaction.value.validation?.preparePostconditions()
                );
                if (preparedPostconditions?.status === 'rejected') {
                    throw new AutomergeStorageTransactionValidationError(preparedPostconditions.reason);
                }
                postconditions = preparedPostconditions?.postconditions;
                assertExecutionAuthorized(options?.shouldExecute);
            } catch (error) {
                const compensationFailure = await compensateAttemptedBatch(attemptedActions, storageTransaction.scope);
                const rollbackFailure = await rollbackAttemptedBatch(attemptedActions, storageTransaction.scope);
                storageTransaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: validationActions });
                if (compensationFailure || rollbackFailure) {
                    return {
                        status: 'failed',
                        reason: appendAbortFailures(failureReason(error), compensationFailure, rollbackFailure),
                        actions: [],
                    };
                }
                if (error instanceof AutomergeStorageTransactionValidationError) {
                    return {
                        status: 'conflicted',
                        reason: failureReason(error),
                        actions: [],
                        failureKind: 'verification',
                    };
                }
                return { status: 'cancelled', reason: failureReason(error), actions: [] };
            }

            registerHandlerCommitValidation(
                storageTransaction,
                executedActions.flatMap((prepared) => (prepared.commitValidation ? [prepared.commitValidation] : [])),
                postconditions
            );

            const committedActions = executedActions.map(({ requestedAction }) => requestedAction);
            const captureActions = executedActions.map(({ action }) => action);
            const executedBatchActions = executedActions.map(createExecutedBatchAction);
            const historyMetadata = prepareBatchHistoryMetadata(executedActions, options);
            let evictedEntryIds: string[] = [];

            try {
                storageTransaction.scope(() => {
                    // History metadata is durable command state; replay and Undo
                    // capabilities remain unpublished until the commit succeeds.
                    if (historyMetadata.size > 0) {
                        evictedEntryIds = runActionHistoryStaging(() =>
                            actionHistoryMetadataPort.recordBatch([...historyMetadata.values()])
                        );
                    }
                    const pendingEffects = executedActions.flatMap((executed): PendingPostCommitEffect[] =>
                        executed.afterCommit ? [getPreparedPendingPostCommitEffect(executed)] : []
                    );
                    options?.onProjectCommitPrepared?.({
                        status: 'committed',
                        actions: executedBatchActions,
                        pendingEffects,
                    });
                });
                storageTransaction.commit();
            } catch (error) {
                let observerWarning: string | null = null;
                if (error instanceof AutomergeStorageTransactionCommittedError) {
                    try {
                        options?.onAmbiguousCommit?.();
                    } catch (observerError) {
                        observerWarning = `Ambiguous commit observer failed: ${failureReason(observerError)}`;
                        logger.error(new Error(observerWarning, { cause: observerError }));
                    }
                    commitRedoInverseCapture({ phase: 'published', actions: captureActions });
                }
                const reason = failureReason(error);
                logger.error(new Error('Action batch storage commit failed', { cause: error }));
                if (error instanceof AutomergeStorageTransactionCommittedError) {
                    let publicationWarning: string | null = null;
                    try {
                        for (const executed of executedActions) {
                            executed.commitValidation?.afterPublication?.();
                        }
                    } catch (publicationError) {
                        publicationWarning = failureReason(publicationError);
                    }
                    const reconciliationWarning = await reconcileAmbiguousRuntime(executedActions);
                    commitRedoInverseCapture({ phase: 'settle', actions: captureActions });
                    const warnings = [observerWarning, publicationWarning, reconciliationWarning].filter(
                        (warning): warning is string => warning !== null
                    );
                    const ambiguousReason = warnings.length > 0 ? `${reason}; ${warnings.join('; ')}` : reason;
                    return {
                        status: 'ambiguous',
                        actions: [],
                        reason: ambiguousReason,
                    };
                }
                const compensationFailure = await compensateAttemptedBatch(attemptedActions, storageTransaction.scope);
                const rollbackFailure = await rollbackAttemptedBatch(attemptedActions, storageTransaction.scope);
                storageTransaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: validationActions });
                if (compensationFailure || rollbackFailure) {
                    return {
                        status: 'failed',
                        reason: appendAbortFailures(reason, compensationFailure, rollbackFailure),
                        actions: [],
                    };
                }
                if (error instanceof AutomergeStorageTransactionValidationError) {
                    return { status: 'conflicted', reason, actions: [], failureKind: 'verification' };
                }
                return { status: 'failed', reason, actions: [] };
            }

            commitRedoInverseCapture({ phase: 'published', actions: captureActions });
            const warningDetails: BatchWarningDetail[] = [];

            try {
                options?.onCommitted?.(committedActions);
            } catch (error) {
                const warning = `Committed observer failed: ${failureReason(error)}`;
                logger.error(new Error(warning, { cause: error }));
                warningDetails.push({ kind: 'observer', message: warning });
            }

            try {
                for (const executed of executedActions) {
                    executed.commitValidation?.afterPublication?.();
                }
                recordCommittedBatch(executedActions, options, historyMetadata, evictedEntryIds);
            } catch (error) {
                const warning = failureReason(error);
                logger.error(new Error('Action batch history recording failed after commit', { cause: error }));
                warningDetails.push({ kind: 'history', message: warning });
            }

            for (const executed of executedActions) {
                if (!executed.afterCommit) {
                    continue;
                }
                try {
                    await executed.afterCommit();
                } catch (effectError) {
                    if (!executed.afterAmbiguousCommit) {
                        const warning = `${executed.action.type} post-commit effect failed: ${failureReason(effectError)}`;
                        logger.error(new Error(warning, { cause: effectError }));
                        warningDetails.push({
                            kind: 'external-effect',
                            message: warning,
                            commandId: executed.envelope.commandId,
                            pendingEffect: getPendingPostCommitEffect(executed, effectError, false),
                        });
                        continue;
                    }

                    try {
                        await executed.afterAmbiguousCommit();
                    } catch (reconciliationError) {
                        const warning = `${executed.action.type} post-commit effect failed: ${failureReason(effectError)}; runtime reconciliation failed: ${failureReason(reconciliationError)}`;
                        logger.error(
                            new AggregateError(
                                [effectError, reconciliationError],
                                `${executed.action.type} post-commit effect and runtime reconciliation both failed`
                            )
                        );
                        warningDetails.push({
                            kind: 'external-effect',
                            message: warning,
                            commandId: executed.envelope.commandId,
                            pendingEffect: getPendingPostCommitEffect(executed, effectError, true),
                        });
                    }
                }
            }

            commitRedoInverseCapture({ phase: 'settle', actions: captureActions });
            if (warningDetails.length > 0) {
                return {
                    status: 'committed-with-warning',
                    actions: executedBatchActions,
                    warning: warningDetails.map(({ message }) => message).join('; '),
                    warningDetails,
                };
            }

            return { status: 'committed', actions: executedBatchActions };
        }
);
