import { undoEntryStoresCommandIdByActionType } from '../../models/UndoEntryCommandIdPolicy';
import { registerActionReplayCapabilities, revokeActionReplayCapability } from '../../stores/actionReplayCapabilities';
import { commitUndoEntries } from '../commitUndoEntries';
import { createUndoEntry } from '../createUndoEntry';
import { recordAction } from '../macro/recording/recordAction';
import { withBatchRestoreTracks } from '../withBatchRestoreTracks';

import type { AppAction } from '#/utils/handlerContract';
import type { ActionHistoryMetadata } from '../actionHistoryMetadataPort';
import type {
    BatchLogger,
    BatchWarningDetail,
    ExecuteAppActionBatchOptions,
    PendingPostCommitEffect,
    PreparedBatchAction,
} from './contract';

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function runBatchPostCommitObserver(
    label: string,
    run: () => void,
    batchLogger: BatchLogger
): BatchWarningDetail | null {
    try {
        run();
        return null;
    } catch (error) {
        const warning = `${label}: ${failureReason(error)}`;
        batchLogger.error(new Error(warning, { cause: error }));
        return { kind: 'observer', message: warning };
    }
}

function appendBatchWarning(warningDetails: BatchWarningDetail[], warning: BatchWarningDetail | null): void {
    if (warning !== null) {
        warningDetails.push(warning);
    }
}

function readDeclaredPendingEffect(error: unknown): Record<string, unknown> | null {
    if (!isRecord(error)) {
        return null;
    }
    if (!isRecord(error.pendingEffect)) {
        return null;
    }
    return error.pendingEffect;
}

function declaredRuntimePendingEffect(
    prepared: PreparedBatchAction,
    declared: Record<string, unknown> | null
): PendingPostCommitEffect | null {
    if (!declared) {
        return null;
    }
    const remediation = declared.remediation;
    if (declared.kind !== 'runtime-graph' || declared.state !== 'pending') {
        return null;
    }
    if (typeof declared.reason !== 'string' || declared.reason.trim().length === 0) {
        return null;
    }
    if (remediation !== 'retry' && remediation !== 'repair') {
        return null;
    }
    return {
        commandId: prepared.envelope.commandId,
        kind: 'runtime-graph',
        operation: prepared.action.type,
        reason: declared.reason,
        remediation,
        state: 'pending',
    };
}

function declaredExternalPendingEffect(
    prepared: PreparedBatchAction,
    declared: Record<string, unknown> | null,
    error: unknown
): PendingPostCommitEffect | null {
    if (!declared) {
        return null;
    }
    const remediation = declared.remediation;
    if (declared.kind !== 'external-effect' || declared.state !== 'pending') {
        return null;
    }
    if (typeof declared.reason !== 'string' || declared.reason.trim().length === 0) {
        return null;
    }
    if (remediation !== 'reconcile' && remediation !== 'manual-repair') {
        return null;
    }
    const effect: PendingPostCommitEffect = {
        commandId: prepared.envelope.commandId,
        kind: 'external-effect',
        operation: prepared.action.type,
        reason: declared.reason,
        remediation,
        state: 'pending',
    };
    if (isRecord(error) && error.failureKind === 'retention-capacity') {
        return { ...effect, failureKind: 'retention-capacity' };
    }
    return effect;
}

function preparedPendingEffect(
    prepared: PreparedBatchAction,
    error: unknown,
    canReconcile: boolean
): PendingPostCommitEffect {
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
    let remediation: 'reconcile' | 'manual-repair' = 'manual-repair';
    if (canReconcile) {
        remediation = 'reconcile';
    }
    return {
        commandId: prepared.envelope.commandId,
        kind: 'external-effect',
        operation: prepared.action.type,
        reason: failureReason(error),
        remediation,
        state: 'pending',
    };
}

function getPendingPostCommitEffect(
    prepared: PreparedBatchAction,
    error: unknown,
    canReconcile: boolean
): PendingPostCommitEffect {
    const declared = readDeclaredPendingEffect(error);
    const runtimeEffect = declaredRuntimePendingEffect(prepared, declared);
    if (runtimeEffect) {
        return runtimeEffect;
    }
    const externalEffect = declaredExternalPendingEffect(prepared, declared, error);
    if (externalEffect) {
        return externalEffect;
    }
    return preparedPendingEffect(prepared, error, canReconcile);
}

async function runBatchAfterCommitEffect(
    executed: PreparedBatchAction,
    warningDetails: BatchWarningDetail[],
    batchLogger: BatchLogger
): Promise<void> {
    if (!executed.afterCommit) {
        return;
    }
    try {
        await executed.afterCommit();
    } catch (effectError) {
        if (!executed.afterAmbiguousCommit) {
            const warning = `${executed.action.type} post-commit effect failed: ${failureReason(effectError)}`;
            batchLogger.error(new Error(warning, { cause: effectError }));
            warningDetails.push({
                kind: 'external-effect',
                message: warning,
                commandId: executed.envelope.commandId,
                pendingEffect: getPendingPostCommitEffect(executed, effectError, false),
            });
            return;
        }
        try {
            await executed.afterAmbiguousCommit();
        } catch (reconciliationError) {
            const warning = `${executed.action.type} post-commit effect failed: ${failureReason(effectError)}; runtime reconciliation failed: ${failureReason(reconciliationError)}`;
            batchLogger.error(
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

export async function runBatchPostCommitEffects(input: {
    executedActions: readonly PreparedBatchAction[];
    committedActions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    historyMetadata: ReadonlyMap<string, ActionHistoryMetadata>;
    evictedEntryIds: readonly string[];
    batchLogger: BatchLogger;
}): Promise<BatchWarningDetail[]> {
    const warningDetails: BatchWarningDetail[] = [];
    try {
        for (const executed of input.executedActions) {
            executed.commitValidation?.afterPublication?.();
        }
        recordCommittedBatch(input.executedActions, input.options, input.historyMetadata, input.evictedEntryIds);
    } catch (error) {
        const warning = failureReason(error);
        input.batchLogger.error(new Error('Action batch history recording failed after commit', { cause: error }));
        warningDetails.push({ kind: 'history', message: warning });
    }

    appendBatchWarning(
        warningDetails,
        runBatchPostCommitObserver(
            'Committed observer failed',
            () => {
                input.options?.onCommitted?.(input.committedActions);
            },
            input.batchLogger
        )
    );

    if (!input.options?.skipMacroRecording) {
        appendBatchWarning(
            warningDetails,
            runBatchPostCommitObserver(
                'Macro recording failed',
                () => {
                    for (const { action } of input.executedActions) {
                        recordAction(action);
                    }
                },
                input.batchLogger
            )
        );
    }

    for (const executed of input.executedActions) {
        await runBatchAfterCommitEffect(executed, warningDetails, input.batchLogger);
    }
    return warningDetails;
}

type BatchRestoreTrack = { trackId: string; trackIndex: number };

type BatchRestoreDevice = { trackId: string; deviceId: string; deviceIndex: number };

type HistoryUnit = {
    metadata: ActionHistoryMetadata;
    inverseAction: AppAction | null;
    undoEntry: ReturnType<typeof createUndoEntry>;
};

function collectBatchRestoreTargets(
    historyActions: readonly PreparedBatchAction[],
    stableHistoryGroupId: string | undefined
): { batchRestoreTracks: BatchRestoreTrack[]; batchRestoreDevices: BatchRestoreDevice[] } {
    const batchRestoreTracks: BatchRestoreTrack[] = [];
    const batchRestoreDevices: BatchRestoreDevice[] = [];
    const restoreActions = stableHistoryGroupId ? historyActions : [];
    for (const prepared of restoreActions) {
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
    return { batchRestoreTracks, batchRestoreDevices };
}

function restoreDeviceSiblings(input: {
    inverseAction: AppAction | null;
    historyGroupId: string | undefined;
    stableHistoryGroupId: string | undefined;
    batchRestoreDevices: readonly BatchRestoreDevice[];
}): AppAction | null {
    if (input.inverseAction?.type !== 'restoreDevice') {
        return input.inverseAction;
    }
    if (input.historyGroupId !== input.stableHistoryGroupId) {
        return input.inverseAction;
    }
    const restoreDeviceTrackId = input.inverseAction.payload.trackId;
    const siblingDevices = input.batchRestoreDevices.filter((candidate) => candidate.trackId === restoreDeviceTrackId);
    if (siblingDevices.length <= 1) {
        return input.inverseAction;
    }
    return {
        ...input.inverseAction,
        payload: {
            ...input.inverseAction.payload,
            batchRestoreDevices: siblingDevices,
        },
    };
}

function buildHistoryUnitEntry(input: {
    prepared: PreparedBatchAction;
    preparedIndex: number;
    historyActions: readonly PreparedBatchAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    metadataByCommandId: ReadonlyMap<string, ActionHistoryMetadata>;
    stableHistoryGroupId: string | undefined;
    batchRestoreTracks: readonly BatchRestoreTrack[];
    batchRestoreDevices: readonly BatchRestoreDevice[];
}): HistoryUnit {
    const { action, description, envelope, handler } = input.prepared;
    if (!description) {
        throw new Error(`Missing history description for ${action.type}`);
    }
    const entryId = envelope.commandId;
    const historyGroupId = handler.batchExecution === 'singleton' ? undefined : input.options?.groupId;
    let inverseAction = withBatchRestoreTracks(description.inverseAction ?? null, {
        historyGroupId,
        stableHistoryGroupId: input.stableHistoryGroupId,
        preparedIndex: input.preparedIndex,
        historyActions: input.historyActions,
        batchRestoreTracks: input.batchRestoreTracks,
    });
    inverseAction = restoreDeviceSiblings({
        inverseAction,
        historyGroupId,
        stableHistoryGroupId: input.stableHistoryGroupId,
        batchRestoreDevices: input.batchRestoreDevices,
    });
    const metadata = input.metadataByCommandId.get(entryId);
    if (!metadata) {
        throw new Error(`Missing staged history metadata for ${action.type}`);
    }
    const storedCommandId = undoEntryStoresCommandIdByActionType[action.type] ? envelope.commandId : undefined;
    const undoEntry = createUndoEntry(
        description.label,
        action,
        inverseAction,
        input.options?.source ?? 'manual',
        description.redoAction,
        storedCommandId
    );
    if (historyGroupId) {
        undoEntry.groupId = historyGroupId;
        undoEntry.groupLabel = input.options?.groupLabel;
    }
    return { metadata, inverseAction, undoEntry };
}

function buildHistoryUnit(input: {
    historyActions: readonly PreparedBatchAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    metadataByCommandId: ReadonlyMap<string, ActionHistoryMetadata>;
    stableHistoryGroupId: string | undefined;
    batchRestoreTracks: readonly BatchRestoreTrack[];
    batchRestoreDevices: readonly BatchRestoreDevice[];
}): HistoryUnit[] {
    return input.historyActions.map((prepared, preparedIndex) =>
        buildHistoryUnitEntry({
            prepared,
            preparedIndex,
            historyActions: input.historyActions,
            options: input.options,
            metadataByCommandId: input.metadataByCommandId,
            stableHistoryGroupId: input.stableHistoryGroupId,
            batchRestoreTracks: input.batchRestoreTracks,
            batchRestoreDevices: input.batchRestoreDevices,
        })
    );
}

function recordCommittedBatch(
    preparedActions: readonly PreparedBatchAction[],
    options: ExecuteAppActionBatchOptions | undefined,
    metadataByCommandId: ReadonlyMap<string, ActionHistoryMetadata>,
    evictedEntryIds: readonly string[]
): void {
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
    const { batchRestoreTracks, batchRestoreDevices } = collectBatchRestoreTargets(
        historyActions,
        stableHistoryGroupId
    );
    const historyUnit = buildHistoryUnit({
        historyActions,
        options,
        metadataByCommandId,
        stableHistoryGroupId,
        batchRestoreTracks,
        batchRestoreDevices,
    });
    if (historyUnit.length === 0) {
        return;
    }
    registerActionReplayCapabilities(
        historyUnit.flatMap(({ metadata, inverseAction }) => {
            if (!inverseAction) {
                return [];
            }
            return [{ entryId: metadata.id, inverseAction, metadata }];
        })
    );
    commitUndoEntries(historyUnit.map(({ undoEntry }) => undoEntry));
    for (const evictedEntryId of evictedEntryIds) {
        revokeActionReplayCapability(evictedEntryId);
    }
}
