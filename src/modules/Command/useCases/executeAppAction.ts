import { inject } from '#/infra/di/inject';
import { logger } from '#/infra/logger/appLogger';
import {
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
    runWithAutomergeStorageTransaction,
    waitForAutomergeSnapshotTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { setSemanticContext, clearSemanticContext } from '#/modules/CrdtDocument/stores';
import {
    type ActionHandler,
    type AppAction,
    type ExecuteOptions,
    type HandlerExecutionResult,
    type HandlerValidationContext,
} from '#/utils/handlerContract';

import {
    AppActionAdmissionRefusedError,
    AppActionBlockedError,
    AppActionCommittedError,
    AppActionConflictError,
    AppActionNotDispatchedError,
    AppActionValidationRefusedError,
} from '../errors/AppActionExecutionError';
import { isActionEntry } from '../models/UndoEntry';
import { undoEntryStoresCommandIdByActionType } from '../models/UndoEntryCommandIdPolicy';
import { type VersionedCommandEnvelope } from '../models/VersionedCommandEnvelope';
import {
    registerActionReplayCapability,
    revokeActionReplayCapability,
    runActionHistoryStaging,
} from '../stores/actionReplayCapabilities';
import { undoStore } from '../stores/undoStore';

import { actionHistoryMetadataPort, type ActionHistoryMetadata } from './actionHistoryMetadataPort';
import { admitAppAction } from './admitAppAction';
import { appendAbortFailures } from './appendAbortFailures';
import { bindCanonicalRedoAction } from './bindCanonicalRedoAction';
import { captureDeviceHistoryRebind } from './captureDeviceHistoryRebind';
import { captureRecordedRedoContext } from './captureRecordedRedoContext';
import { commitRedoInverseCapture } from './commitRedoInverseCapture';
import { commitUndoEntry } from './commitUndoEntry';
import { type AbortCompensation, compensateAbortedActions } from './compensateAbortedActions';
import { createExecutionCommandEnvelope } from './createExecutionCommandEnvelope';
import { createHandlerValidationContext } from './createHandlerValidationContext';
import { createUndoEntry } from './createUndoEntry';
import { getCommandHandler } from './getCommandHandler';
import { getProjectMutationAdmissionFailure } from './getProjectMutationAdmissionFailure';
import { getVersionedCommandArgumentsDigest } from './getVersionedCommandArgumentsDigest';
import { recordAction } from './macro/recording/recordAction';
import { materializeCommandApplicationIds } from './materializeCommandApplicationIds';
import { materializeCommandHandlerArguments } from './materializeCommandHandlerArguments';
import { recordedHistoryExecutionContext } from './recordedHistoryExecutionContext';
import { registerHandlerCommitValidation } from './registerHandlerCommitValidation';
import { rollbackAbortedActions } from './rollbackAbortedActions';
import { traceAppAction } from './traceAppAction';

export type ExecuteAppActionOptions = ExecuteOptions & {
    /** Preserve the originating history identity while replay refreshes a capture. */
    undoEntryId?: string;
    authorizeFirstHandler?: () => string | null;
    commandEnvelope?: VersionedCommandEnvelope;
    onCommitted?: () => void;
    /** Observe an isolated copy of final owner arguments, including a successful noop's arguments.
     * This grants no commit authority; callers consume it only after dispatch succeeds. */
    observeMaterializedAction?: (action: Readonly<AppAction>) => void;
    deviceParameterRuntimeAuthority?: HandlerValidationContext['deviceParameterRuntimeAuthority'];
    /**
     * Synchronous authority check on this action's project transaction, after the
     * handler stages its writes and immediately before storage commits them.
     * False aborts the action without history or committed observers. Runtime-only
     * handlers have no project transaction and do not consult this predicate.
     */
    shouldCommit?: () => boolean;
    /**
     * Set by undo, redo, revert and macro replay, which re-run an action already recorded. They keep the
     * replay behaviour they always had and skip the handler's `validate`, which judges a new request.
     */
    replaysRecordedAction?: boolean;
};

type ExecuteAppAction = (action: AppAction, options?: ExecuteAppActionOptions) => Promise<void>;

function collapseCommittedFailures(failures: readonly unknown[], message: string): unknown {
    if (failures.length === 1) {
        return failures[0];
    }
    return new AggregateError(failures, message);
}

type AttemptedAction = {
    readonly actionType: string;
    readonly rollback: (() => void | Promise<void>) | null;
    /** Read when the action aborts: a handler assigns its inverse while it executes. */
    readonly readCompensation: () => AbortCompensation;
};

type AbortFailures = {
    readonly compensation: string | null;
    readonly rollback: string | null;
};

/**
 * Undoes what the handler changed outside the document, inside the still-open
 * transaction, and aborts it. Compensation, then rollback, then abort, in the
 * batch's order: both read the state the action left, and an aborted transaction
 * refuses re-entry. Returns their failures, which the caller reports in place of
 * the abort's own cause.
 */
async function compensateRollbackAndAbort(
    transaction: Pick<ReturnType<typeof runWithAutomergeStorageTransaction>, 'abort' | 'scope'>,
    attempted: AttemptedAction
): Promise<AbortFailures> {
    const compensation = await compensateAbortedActions([attempted.readCompensation()], transaction.scope);
    const rollback = await rollbackAbortedActions([attempted], transaction.scope);
    transaction.abort();
    return { compensation, rollback };
}

function hasAbortFailure(failures: AbortFailures | null): boolean {
    return failures !== null && (failures.compensation !== null || failures.rollback !== null);
}

/** A failed compensation or rollback leaves the runtime out of step with the document, so it outranks a retryable conflict. */
function withAbortFailures(error: unknown, failures: AbortFailures | null): unknown {
    if (!failures || !hasAbortFailure(failures)) {
        return error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    return new Error(appendAbortFailures(reason, failures.compensation, failures.rollback), { cause: error });
}

/**
 * The singular `*Id` fields a payload names its target by. Same-type actions
 * share one payload schema, so the ids present decide the comparison; a value
 * that is not a primitive id (arrays, nested snapshots) names no direct target.
 */
function coalesceTargetIds(action: AppAction): Map<string, string | number> {
    const payload: Record<string, unknown> = action.payload ?? {};
    const targets = new Map<string, string | number>();
    for (const [field, value] of Object.entries(payload)) {
        if (!field.endsWith('Id')) {
            continue;
        }
        if (typeof value === 'string' || typeof value === 'number') {
            targets.set(field, value);
        }
    }
    return targets;
}

/**
 * Whether a coalescing action may merge into the previous entry's action.
 *
 * Matching the action type alone let a double-click reset on one track join an
 * older, unrelated fader move on another (#4616): the reset adopted that
 * entry's group and one Undo reverted both. The ids must name the same target,
 * and an id field only one side carries refuses the merge. A payload with no
 * id field targets a singleton (the master fader) and stays type-only.
 */
function coalesceTargetsMatch(previous: AppAction, next: AppAction): boolean {
    if (previous.type !== next.type) {
        return false;
    }
    const previousTargets = coalesceTargetIds(previous);
    const nextTargets = coalesceTargetIds(next);
    if (previousTargets.size !== nextTargets.size) {
        return false;
    }
    for (const [field, value] of previousTargets) {
        if (nextTargets.get(field) !== value) {
            return false;
        }
    }
    return true;
}

/**
 * Refuses a new request its handler's `validate` rejects, before it is described or written, judging it
 * as the batch route judges a one-action batch, marked as dispatched alone so a precondition that guards
 * only batch co-execution stands aside. A request the handler reports as a no-op is not judged: it writes
 * nothing and returns as silently as it always did.
 */
function assertHandlerAdmitsRequest(
    action: AppAction,
    handler: ActionHandler,
    options: ExecuteAppActionOptions | undefined
): void {
    if (options?.replaysRecordedAction === true || !handler.validate || handler.isNoop?.(action)) {
        return;
    }
    const context: HandlerValidationContext = {
        ...createHandlerValidationContext([action], 0, options?.signal, options?.undoEntryId),
        dispatchedAlone: true,
    };
    if (handler.validate(action, context)) {
        return;
    }
    throw new AppActionValidationRefusedError(
        action.type,
        handler.validationRefusalReason?.(action, context) ?? undefined
    );
}

export const executeAppAction: ExecuteAppAction = inject({ logger })(
    ({ logger }) =>
        async function executeAppAction(action: AppAction, options?: ExecuteAppActionOptions): Promise<void> {
            const requestedAction = action;
            const undoEntryId = options?.undoEntryId;
            const rebindDeviceHistory = captureDeviceHistoryRebind(requestedAction, undoEntryId);
            const recordedRedo = options?.skipUndo ? captureRecordedRedoContext(action) : undefined;
            const materialized = options?.commandEnvelope
                ? { action, applicationAssignedIds: options.commandEnvelope.applicationAssignedIds }
                : materializeCommandApplicationIds(action);
            action = materialized.action;
            const runtimeAuthorityContext: {
                deviceParameterRuntimeAuthority?: HandlerValidationContext['deviceParameterRuntimeAuthority'];
            } = {};
            if (options?.deviceParameterRuntimeAuthority) {
                runtimeAuthorityContext.deviceParameterRuntimeAuthority = options.deviceParameterRuntimeAuthority;
            }
            traceAppAction(action.type, options?.source ?? 'manual');

            const handler = getCommandHandler(action);
            if (!handler) {
                const error = new AppActionNotDispatchedError(action.type);
                logger.error(error);
                throw error;
            }
            type Context = NonNullable<Parameters<typeof materializeCommandHandlerArguments>[2]>;
            let materializationContext: { -readonly [K in keyof Context]: Context[K] } | undefined;
            if (undoEntryId !== undefined || recordedRedo !== undefined) {
                materializationContext = { actions: [action], actionIndex: 0 };
                if (undoEntryId !== undefined) {
                    materializationContext.undoEntryId = undoEntryId;
                }
                if (recordedRedo !== undefined) {
                    materializationContext.recordedRedo = recordedRedo;
                }
            }
            const materializeAtExecution =
                handler.materializeCommandArgumentsAt === 'execution' &&
                handler.executionKind !== 'runtime' &&
                options?.commandEnvelope === undefined &&
                recordedRedo === undefined;
            if (!materializeAtExecution) {
                action = materializeCommandHandlerArguments(action, handler, materializationContext);
                bindCanonicalRedoAction(requestedAction, action, recordedRedo);
            }
            const historyGroupId = handler.batchExecution === 'singleton' ? undefined : options?.groupId;
            const historyGroupLabel = historyGroupId ? options?.groupLabel : undefined;
            if (
                options?.commandEnvelope &&
                (options.commandEnvelope.operation !== action.type ||
                    options.commandEnvelope.argumentsDigest !==
                        getVersionedCommandArgumentsDigest({
                            operation: action.type,
                            arguments: action.payload ?? {},
                        }))
            ) {
                throw new Error(`Command envelope does not match action ${action.type}`);
            }

            if (handler.executionKind === 'runtime') {
                if (options?.shouldExecute && !options.shouldExecute()) {
                    return;
                }

                assertHandlerAdmitsRequest(action, handler, options);
                options?.observeMaterializedAction?.(structuredClone(action));
                if (handler.isNoop?.(action)) {
                    return;
                }

                const authorizationFailure = options?.authorizeFirstHandler?.() ?? null;
                if (authorizationFailure) {
                    throw new AppActionConflictError(action.type, authorizationFailure);
                }

                const command = options?.commandEnvelope
                    ? { action, envelope: options.commandEnvelope }
                    : createExecutionCommandEnvelope({
                          action,
                          applicationAssignedIds: materialized.applicationAssignedIds,
                          expectedEffect: action.type,
                          options,
                      });
                action = command.action;

                let runtime_result: HandlerExecutionResult | void;
                try {
                    const runtimeContext: HandlerValidationContext = {
                        ...runtimeAuthorityContext,
                        actions: [action],
                        actionIndex: 0,
                        signal: options?.signal,
                        onDeferredEffectAttempt: options?.onDeferredEffectAttempt,
                        workOwner: options?.workOwner,
                    };
                    runtime_result = await handler.execute(action, runtimeContext);
                    runtime_result?.commitValidation?.release();
                } catch (error) {
                    logger.error(new Error(`Action handler rejected for action: ${action.type}`, { cause: error }));
                    throw error;
                }

                if (runtime_result?.status === 'no-write') {
                    return;
                }
                if (runtime_result?.status === 'conflict') {
                    throw new AppActionConflictError(action.type, runtime_result.reason);
                }

                const committed_failures: unknown[] = [];
                try {
                    options?.onCommitted?.();
                } catch (error) {
                    committed_failures.push(error);
                }
                try {
                    await runtime_result?.afterRuntimeExecution?.();
                } catch (error) {
                    committed_failures.push(error);
                }
                if (committed_failures.length > 0) {
                    const cause = collapseCommittedFailures(
                        committed_failures,
                        'Runtime action and committed observer both completed with errors'
                    );
                    const committed_error = new AppActionCommittedError(action.type, cause);
                    logger.error(committed_error);
                    throw committed_error;
                }
                return;
            }

            await waitForAutomergeSnapshotTransaction(options?.snapshotTransaction);

            if (options?.shouldExecute && !options.shouldExecute()) {
                return;
            }

            if (materializeAtExecution) {
                action = materializeCommandHandlerArguments(action, handler, materializationContext);
            }

            const authorizationFailure = options?.authorizeFirstHandler?.() ?? null;
            if (authorizationFailure) {
                throw new AppActionConflictError(action.type, authorizationFailure);
            }

            // The repair action itself is the one admitted route through this
            // gate while it holds; everything else is still refused.
            const admission = admitAppAction(action);
            if (!admission.admitted) {
                throw new AppActionAdmissionRefusedError(action.type);
            }
            // The commit re-asks the footprint captured at this preflight.
            const production_brief_admission = { allowsCurrent: admission.briefAllowsCurrent };

            assertHandlerAdmitsRequest(action, handler, options);
            options?.observeMaterializedAction?.(structuredClone(action));
            if (handler.isNoop?.(action)) {
                return;
            }

            // Capture undo info BEFORE executing — this lets describe() snapshot current
            // state for destructive actions like removeTrack / removeClip.
            let undoResult: {
                label: string;
                inverseAction?: AppAction | null;
                redoAction?: AppAction;
            } | null = null;
            if (handler.undoable) {
                if (recordedRedo) {
                    undoResult = handler.describe(action, { actions: [action], actionIndex: 0, recordedRedo });
                } else {
                    undoResult = handler.describe(action);
                }
            }

            const command = options?.commandEnvelope
                ? { action, envelope: options.commandEnvelope }
                : createExecutionCommandEnvelope({
                      action,
                      applicationAssignedIds: materialized.applicationAssignedIds,
                      expectedEffect: undoResult?.label ?? action.type,
                      options,
                  });
            action = command.action;

            // The rollback is prepared against the same store state the handler is about to
            // read, before anything is written, exactly where the batch path prepares it.
            // The inverse is read from the described result at abort time, as the batch does,
            // because a handler may assign it while it executes.
            // The batch reports a handler that needs compensation but described no inverse as a
            // failed abort. A single action has no atomic-batch preflight that refuses such a
            // handler up front, and every non-undoable handler is one, so here an absent inverse
            // means nothing to replay and the abort keeps its own classification.
            const described = undoResult;
            const abortContext: HandlerValidationContext = {
                ...runtimeAuthorityContext,
                actions: [action],
                actionIndex: 0,
            };
            const replayContext = recordedHistoryExecutionContext(undoEntryId);
            const executionContext: HandlerValidationContext = {
                ...runtimeAuthorityContext,
                ...replayContext,
                actions: [action],
                actionIndex: 0,
                undoEntryId: undoEntryId ?? command.envelope.commandId,
                rebindDeviceHistory,
                signal: options?.signal,
                onDeferredEffectAttempt: options?.onDeferredEffectAttempt,
                workOwner: options?.workOwner,
            };
            const attempted: AttemptedAction = {
                actionType: action.type,
                rollback: handler.prepareAbort?.(action, abortContext) ?? null,
                readCompensation: () => {
                    const inverseAction = described?.inverseAction ?? null;
                    return {
                        actionType: action.type,
                        requiresAbortCompensation:
                            (handler.requiresAbortCompensation ?? true) && inverseAction !== null,
                        inverseAction,
                        commandId: command.envelope.commandId,
                        groupId: command.envelope.groupId,
                    };
                },
            };

            // Set semantic context so AutomergeStorage attaches a message to the CRDT change.
            // This makes `Automerge.getHistory()` return readable change descriptions.
            const label = undoResult?.label ?? action.type;
            setSemanticContext({
                message: label,
                actionKind: action.type,
                entityRefs: [],
            });

            let execution_result: HandlerExecutionResult | void;
            const storage_transaction = runWithAutomergeStorageTransaction(options?.snapshotTransaction, () =>
                handler.execute(action, executionContext)
            );
            if (storage_transaction.status === 'threw') {
                const error = storage_transaction.error;
                const abortFailures = await compensateRollbackAndAbort(storage_transaction, attempted);
                commitRedoInverseCapture({ phase: 'discard', actions: [action] });
                try {
                    clearSemanticContext();
                } catch (clear_error) {
                    logger.error(
                        new Error(`Semantic context cleanup failed for action: ${action.type}`, {
                            cause: clear_error,
                        })
                    );
                }
                logger.error(new Error(`Action handler rejected for action: ${action.type}`, { cause: error }));
                if (error instanceof AutomergeStorageWriteConflictError && !hasAbortFailure(abortFailures)) {
                    throw new AppActionConflictError(action.type);
                }
                throw withAbortFailures(error, abortFailures);
            }
            // A gate that started refusing while the handler ran is the same admission
            // refusal the preflight reports, so callers handle both the same way.
            const admission_commit: { failure: string | null } = { failure: null };
            storage_transaction.validateCommit(() => {
                admission_commit.failure = getProjectMutationAdmissionFailure();
                return admission_commit.failure;
            });
            storage_transaction.validateCommit(() => {
                admission_commit.failure = production_brief_admission.allowsCurrent()
                    ? null
                    : 'The production brief locks what this action changes';
                return admission_commit.failure;
            });
            let caller_commit_denied = false;
            if (options?.shouldCommit) {
                const shouldCommit = options.shouldCommit;
                storage_transaction.validateCommit(() => {
                    caller_commit_denied = !shouldCommit();
                    return caller_commit_denied ? `Action commit authority withdrawn: ${action.type}` : null;
                });
            }
            try {
                execution_result = await storage_transaction.value;
                execution_result?.commitValidation?.release();
            } catch (error) {
                const abortFailures = await compensateRollbackAndAbort(storage_transaction, attempted);
                commitRedoInverseCapture({ phase: 'discard', actions: [action] });
                try {
                    clearSemanticContext();
                } catch (clear_error) {
                    logger.error(
                        new Error(`Semantic context cleanup failed for action: ${action.type}`, {
                            cause: clear_error,
                        })
                    );
                }
                logger.error(new Error(`Action handler rejected for action: ${action.type}`, { cause: error }));
                if (error instanceof AutomergeStorageWriteConflictError && !hasAbortFailure(abortFailures)) {
                    throw new AppActionConflictError(action.type);
                }
                throw withAbortFailures(error, abortFailures);
            }

            // A handler that reports no write or a conflict declined before changing
            // anything, as the batch path treats it, so there is nothing to roll back; a
            // rollback would also write the runtime past the eligibility checks that refused.
            if (execution_result?.status === 'no-write') {
                storage_transaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: [action] });
                clearSemanticContext();
                return;
            }
            if (execution_result?.status === 'conflict') {
                const refusal = execution_result.reason;
                storage_transaction.abort();
                commitRedoInverseCapture({ phase: 'discard', actions: [action] });
                clearSemanticContext();
                if (execution_result.blocked === true) {
                    throw new AppActionBlockedError(action.type, refusal);
                }
                throw new AppActionConflictError(action.type, refusal);
            }

            const historyMetadata: ActionHistoryMetadata | null =
                !options?.skipUndo && handler.undoable
                    ? {
                          id: command.envelope.commandId,
                          label,
                          actionKind: action.type,
                          source: options?.source ?? 'manual',
                          timestamp: command.envelope.issuedAt,
                          groupId: historyGroupId,
                          groupLabel: historyGroupLabel,
                          reverted: false,
                      }
                    : null;
            let evictedEntryIds: string[] = [];

            try {
                registerHandlerCommitValidation(
                    storage_transaction,
                    execution_result?.commitValidation ? [execution_result.commitValidation] : []
                );
                // Durable bookkeeping shares the command's publication owner. Session
                // Undo/replay authority is installed only after this commit succeeds.
                storage_transaction.scope(() => {
                    if (historyMetadata) {
                        evictedEntryIds = runActionHistoryStaging(() =>
                            actionHistoryMetadataPort.record(historyMetadata)
                        );
                    }
                });
                storage_transaction.commit();
            } catch (error) {
                // A commit that already reached storage cannot be undone by rolling the
                // runtime back; the ambiguous-commit reconciliation below owns that case.
                const reachedStorage = error instanceof AutomergeStorageTransactionCommittedError;
                const abortFailures = reachedStorage
                    ? null
                    : await compensateRollbackAndAbort(storage_transaction, attempted);
                if (reachedStorage) {
                    commitRedoInverseCapture({ phase: 'published', actions: [action] });
                    storage_transaction.abort();
                } else {
                    commitRedoInverseCapture({ phase: 'discard', actions: [action] });
                }
                let semantic_cleanup_failure: { error: unknown } | null = null;
                try {
                    clearSemanticContext();
                } catch (clear_error) {
                    semantic_cleanup_failure = { error: clear_error };
                    logger.error(
                        new Error(`Semantic context cleanup failed for action: ${action.type}`, {
                            cause: clear_error,
                        })
                    );
                }
                if (reachedStorage) {
                    const committedFailures: unknown[] = [error.cause];
                    try {
                        execution_result?.commitValidation?.afterPublication?.();
                        await execution_result?.afterAmbiguousCommit?.();
                    } catch (reconciliationError) {
                        committedFailures.push(reconciliationError);
                    }
                    commitRedoInverseCapture({ phase: 'settle', actions: [action] });
                    const committedCause = collapseCommittedFailures(
                        committedFailures,
                        'Storage commit or runtime reconciliation failed'
                    );
                    const committed_error = new AppActionCommittedError(action.type, committedCause);
                    logger.error(committed_error);
                    throw committed_error;
                }
                if (
                    !hasAbortFailure(abortFailures) &&
                    caller_commit_denied &&
                    error instanceof AutomergeStorageTransactionValidationError
                ) {
                    if (semantic_cleanup_failure !== null) {
                        throw semantic_cleanup_failure.error;
                    }
                    return;
                }
                if (
                    !hasAbortFailure(abortFailures) &&
                    admission_commit.failure !== null &&
                    error instanceof AutomergeStorageTransactionValidationError
                ) {
                    throw new AppActionAdmissionRefusedError(action.type, admission_commit.failure);
                }
                if (!hasAbortFailure(abortFailures) && error instanceof AutomergeStorageWriteConflictError) {
                    throw new AppActionConflictError(action.type);
                }
                logger.error(new Error(`Action storage commit failed for action: ${action.type}`, { cause: error }));
                throw withAbortFailures(error, abortFailures);
            }

            commitRedoInverseCapture({ phase: 'published', actions: [action] });
            let committed_failure: unknown;
            try {
                clearSemanticContext();
            } catch (error) {
                committed_failure = error;
            }

            try {
                execution_result?.commitValidation?.afterPublication?.();
                options?.onCommitted?.();

                if (!options?.skipMacroRecording) {
                    // Record to macro playback
                    recordAction(action);
                }

                if (!options?.skipUndo) {
                    // Record undoable actions to global history (skip UI-only actions like panel toggles)
                    if (historyMetadata) {
                        const entry_id = command.envelope.commandId;
                        const inverse_action = undoResult?.inverseAction ?? null;
                        const metadata = historyMetadata;
                        for (const evicted_entry_id of evictedEntryIds) {
                            revokeActionReplayCapability(evicted_entry_id);
                        }
                        if (inverse_action) {
                            registerActionReplayCapability({
                                entryId: entry_id,
                                inverseAction: inverse_action,
                                metadata,
                            });
                        }
                    }

                    if (undoResult) {
                        const entry = createUndoEntry(
                            undoResult.label,
                            action,
                            undoResult.inverseAction ?? null,
                            options?.source ?? 'manual',
                            undoResult.redoAction,
                            undoEntryStoresCommandIdByActionType[action.type] ? command.envelope.commandId : undefined
                        );
                        const previousEntry = undoStore.value?.past.at(-1);
                        if (
                            options?.coalesceWithPrevious &&
                            previousEntry &&
                            isActionEntry(previousEntry) &&
                            coalesceTargetsMatch(previousEntry.action, action)
                        ) {
                            const groupId = previousEntry.groupId ?? `group-${crypto.randomUUID().slice(0, 8)}`;
                            previousEntry.groupId = groupId;
                            entry.groupId = groupId;
                            if (previousEntry.groupLabel) {
                                entry.groupLabel = previousEntry.groupLabel;
                            }
                        } else if (historyGroupId) {
                            entry.groupId = historyGroupId;
                            entry.groupLabel = historyGroupLabel;
                        }
                        commitUndoEntry(entry);
                    }
                }
            } catch (error) {
                committed_failure ??= error;
            }

            try {
                await execution_result?.afterCommit?.();
            } catch (effect_error) {
                const reconcile_runtime = execution_result?.afterAmbiguousCommit;
                if (!reconcile_runtime) {
                    committed_failure ??= effect_error;
                } else {
                    try {
                        await reconcile_runtime();
                    } catch (reconciliation_error) {
                        const runtime_failure = new AggregateError(
                            [effect_error, reconciliation_error],
                            'Post-commit effect and runtime reconciliation both failed'
                        );
                        if (committed_failure) {
                            committed_failure = new AggregateError(
                                [committed_failure, runtime_failure],
                                'Post-commit processing and runtime recovery failed'
                            );
                        } else {
                            committed_failure = runtime_failure;
                        }
                    }
                }
            }

            commitRedoInverseCapture({ phase: 'settle', actions: [action] });
            if (committed_failure) {
                const committed_error = new AppActionCommittedError(action.type, committed_failure);
                logger.error(committed_error);
                throw committed_error;
            }
        }
);
