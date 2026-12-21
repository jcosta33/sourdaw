import { waitForAutomergeSnapshotTransaction } from '#/infra/store/storage/createAutomergeStorage';

import { bindCanonicalRedoAction } from '../bindCanonicalRedoAction';
import { captureDeviceHistoryRebind } from '../captureDeviceHistoryRebind';
import { captureRecordedRedoContext } from '../captureRecordedRedoContext';
import { createExecutionCommandEnvelope } from '../createExecutionCommandEnvelope';
import { describeCommandConflict } from '../describeCommandConflict';
import { getCommandHandler } from '../getCommandHandler';
import { getVersionedCommandArgumentsDigest } from '../getVersionedCommandArgumentsDigest';
import { materializeCommandApplicationIds } from '../materializeCommandApplicationIds';
import { materializeCommandHandlerArguments } from '../materializeCommandHandlerArguments';
import { productionBriefAdmissionPort } from '../productionBriefAdmissionPort';
import { recordedHistoryExecutionContext } from '../recordedHistoryExecutionContext';

import { admitPreparedBatchActions } from './admission';

import type {
    AppAction,
    HandlerDescribeResult,
    HandlerMaterializationContext,
    HandlerValidationContext,
} from '#/utils/handlerContract';
import type { VersionedCommandEnvelope } from '../../models/VersionedCommandEnvelope';
import type { CommandBatchValidationPreparation } from '../commandBatchValidation';
import type {
    AdmissionMaterializedBatchAction,
    CanonicalizedBatchAction,
    ExecuteAppActionBatchOptions,
    ExecuteAppActionBatchResult,
    PreparedBatchAction,
} from './contract';

function failureReason(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function materializationContext(input: {
    actions: readonly AppAction[];
    actionIndex: number;
    materializedActions: ReadonlyArray<AdmissionMaterializedBatchAction | undefined>;
    undoEntryIds: readonly string[] | undefined;
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
    action: AppAction;
}): HandlerMaterializationContext {
    let context: HandlerMaterializationContext = {
        actions: input.actions,
        preparedPrefix: input.actions
            .slice(0, input.actionIndex)
            .map((prior, index) => input.materializedActions[index]?.action ?? prior),
        actionIndex: input.actionIndex,
    };
    const undoEntryId = input.undoEntryIds?.[input.actionIndex];
    if (undoEntryId !== undefined) {
        context = { ...context, undoEntryId };
    }
    const recordedRedo = input.recordedRedos.get(input.action);
    if (recordedRedo !== undefined) {
        context = { ...context, recordedRedo };
    }
    return context;
}

function materializeAdmissionBatchActions(input: {
    actions: readonly AppAction[];
    undoEntryIds: readonly string[] | undefined;
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
}):
    | { status: 'ready'; materializedActions: Array<AdmissionMaterializedBatchAction | undefined> }
    | {
          status: 'rejected';
          reason: string;
      } {
    const materializedActions: Array<AdmissionMaterializedBatchAction | undefined> = [];
    for (const [actionIndex, action] of input.actions.entries()) {
        const handler = getCommandHandler(action);
        if (handler?.materializeCommandArgumentsAt !== 'admission') {
            materializedActions.push(undefined);
            continue;
        }
        try {
            materializedActions.push({
                action: materializeCommandHandlerArguments(
                    action,
                    handler,
                    materializationContext({
                        actions: input.actions,
                        actionIndex,
                        materializedActions,
                        undoEntryIds: input.undoEntryIds,
                        recordedRedos: input.recordedRedos,
                        action,
                    })
                ),
                handler,
            });
        } catch (error) {
            return {
                status: 'rejected',
                reason: `Could not preflight ${action.type}: ${failureReason(error)}`,
            };
        }
    }
    return { status: 'ready', materializedActions };
}

function canonicalMaterializationContext(input: {
    actions: readonly AppAction[];
    actionIndex: number;
    canonicalizedActions: readonly CanonicalizedBatchAction[];
    undoEntryIds: readonly string[] | undefined;
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
    requestedAction: AppAction;
}): HandlerMaterializationContext {
    let context: HandlerMaterializationContext = {
        actions: input.actions,
        preparedPrefix: input.canonicalizedActions.map((prior) => prior.action),
        actionIndex: input.actionIndex,
    };
    const undoEntryId = input.undoEntryIds?.[input.actionIndex];
    if (undoEntryId !== undefined) {
        context = { ...context, undoEntryId };
    }
    const recordedRedo = input.recordedRedos.get(input.requestedAction);
    if (recordedRedo !== undefined) {
        context = { ...context, recordedRedo };
    }
    return context;
}

function envelopeRejectsAction(input: {
    suppliedEnvelope: CanonicalizedBatchAction['suppliedEnvelope'];
    action: AppAction;
    groupId: string | undefined;
}): boolean {
    if (!input.suppliedEnvelope) {
        return false;
    }
    if (input.suppliedEnvelope.operation !== input.action.type) {
        return true;
    }
    if (input.suppliedEnvelope.groupId !== input.groupId) {
        return true;
    }
    return (
        input.suppliedEnvelope.argumentsDigest !==
        getVersionedCommandArgumentsDigest({
            operation: input.action.type,
            arguments: input.action.payload ?? {},
        })
    );
}

function canonicalizedInputAction(input: {
    suppliedEnvelope: CanonicalizedBatchAction['suppliedEnvelope'];
    capturedAction: AppAction;
}): { action: AppAction; applicationAssignedIds: CanonicalizedBatchAction['applicationAssignedIds'] } {
    if (input.suppliedEnvelope) {
        return {
            action: input.capturedAction,
            applicationAssignedIds: input.suppliedEnvelope.applicationAssignedIds,
        };
    }
    return materializeCommandApplicationIds(input.capturedAction);
}

function validateCanonicalizedAction(input: {
    action: AppAction;
    handler: CanonicalizedBatchAction['handler'];
    admissionMaterialized: AdmissionMaterializedBatchAction | undefined;
    options: ExecuteAppActionBatchOptions | undefined;
    actions: readonly AppAction[];
    index: number;
    canonicalizedActions: readonly CanonicalizedBatchAction[];
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
    requestedAction: AppAction;
    suppliedEnvelope: CanonicalizedBatchAction['suppliedEnvelope'];
}): { status: 'ready'; action: AppAction } | { status: 'rejected'; reason: string } {
    try {
        let action = input.action;
        if (!input.admissionMaterialized) {
            action = materializeCommandHandlerArguments(
                action,
                input.handler,
                canonicalMaterializationContext({
                    actions: input.actions,
                    actionIndex: input.index,
                    canonicalizedActions: input.canonicalizedActions,
                    undoEntryIds: input.options?.undoEntryIds,
                    recordedRedos: input.recordedRedos,
                    requestedAction: input.requestedAction,
                })
            );
        }
        if (
            envelopeRejectsAction({
                suppliedEnvelope: input.suppliedEnvelope,
                action,
                groupId: input.options?.groupId,
            })
        ) {
            return {
                status: 'rejected',
                reason: `Command envelope does not match action ${action.type}`,
            };
        }
        return { status: 'ready', action };
    } catch (error) {
        return {
            status: 'rejected',
            reason: `Could not preflight ${input.action.type}: ${failureReason(error)}`,
        };
    }
}

function canonicalizeRequestedAction(input: {
    actions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    admissionMaterialized: AdmissionMaterializedBatchAction | undefined;
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
    canonicalizedActions: readonly CanonicalizedBatchAction[];
    requestedAction: AppAction;
    index: number;
}): { status: 'ready'; action: CanonicalizedBatchAction } | { status: 'rejected'; reason: string } {
    const suppliedEnvelope = input.options?.commandEnvelopes?.[input.index];
    const admissionMaterialized = input.admissionMaterialized;
    const capturedAction = admissionMaterialized?.action ?? input.requestedAction;
    const materialized = canonicalizedInputAction({ suppliedEnvelope, capturedAction });
    const handler = admissionMaterialized?.handler ?? getCommandHandler(materialized.action);
    if (!handler) {
        return {
            status: 'rejected',
            reason: `No registered handler for action: ${materialized.action.type}`,
        };
    }
    const validated = validateCanonicalizedAction({
        action: materialized.action,
        handler,
        admissionMaterialized,
        options: input.options,
        actions: input.actions,
        index: input.index,
        canonicalizedActions: input.canonicalizedActions,
        recordedRedos: input.recordedRedos,
        requestedAction: input.requestedAction,
        suppliedEnvelope,
    });
    if (validated.status === 'rejected') {
        return validated;
    }
    bindCanonicalRedoAction(input.requestedAction, validated.action, input.recordedRedos.get(input.requestedAction));
    return {
        status: 'ready',
        action: {
            action: validated.action,
            requestedAction: input.requestedAction,
            applicationAssignedIds: materialized.applicationAssignedIds,
            handler,
            suppliedEnvelope,
        },
    };
}

function canonicalizeRequestedBatchActions(input: {
    actions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
    admissionMaterializedActions: ReadonlyArray<AdmissionMaterializedBatchAction | undefined>;
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
}): { status: 'ready'; canonicalizedActions: CanonicalizedBatchAction[] } | { status: 'rejected'; reason: string } {
    const canonicalizedActions: CanonicalizedBatchAction[] = [];
    for (const [index, requestedAction] of input.actions.entries()) {
        const result = canonicalizeRequestedAction({
            actions: input.actions,
            options: input.options,
            admissionMaterialized: input.admissionMaterializedActions[index],
            recordedRedos: input.recordedRedos,
            canonicalizedActions,
            requestedAction,
            index,
        });
        if (result.status === 'rejected') {
            return result;
        }
        canonicalizedActions.push(result.action);
    }
    return { status: 'ready', canonicalizedActions };
}

function describeBatchAction(
    action: AppAction,
    handler: CanonicalizedBatchAction['handler'],
    context: HandlerValidationContext
): { status: 'ready'; description: HandlerDescribeResult | null } | { status: 'rejected'; reason: string } {
    try {
        let description: HandlerDescribeResult | null = null;
        if (handler.undoable || handler.executionKind === 'runtime') {
            description = handler.describe(action, context);
        }
        return { status: 'ready', description };
    } catch (error) {
        return { status: 'rejected', reason: `Could not preflight ${action.type}: ${failureReason(error)}` };
    }
}

function uncompensableActionRefusal(input: {
    action: AppAction;
    handler: CanonicalizedBatchAction['handler'];
    description: HandlerDescribeResult | null;
    context: HandlerValidationContext;
    options: ExecuteAppActionBatchOptions;
}): string | null {
    if (input.handler.executionKind === 'runtime' || input.description?.inverseAction) {
        return null;
    }
    if (input.handler.isNoop?.(input.action, recordedHistoryExecutionContext(input.options.undoEntryIds))) {
        return null;
    }
    const refusal = input.handler.compensationRefusalReason?.(input.action, input.context);
    if (refusal) {
        return describeCommandConflict(input.action.type, refusal);
    }
    return `Action is not compensable inside an atomic batch: ${input.action.type}`;
}

function compensationGuardRefusal(input: {
    action: AppAction;
    inverseAction: AppAction;
    canonicalActions: readonly AppAction[];
    index: number;
    options: ExecuteAppActionBatchOptions;
}): string | null {
    const inverseHandler = getCommandHandler(input.inverseAction);
    const compensationActions = [...input.canonicalActions.slice(0, input.index + 1), input.inverseAction];
    if (
        !inverseHandler?.validate ||
        inverseHandler.batchRestriction === 'missing-validation' ||
        inverseHandler.canReapplyAfterDivergence?.(input.inverseAction, {
            actions: compensationActions,
            actionIndex: compensationActions.length - 1,
            signal: input.options.signal,
        }) !== true
    ) {
        return `Action compensation is not guarded inside an atomic batch: ${input.action.type}`;
    }
    return null;
}

function compensationRefusal(input: {
    action: AppAction;
    handler: CanonicalizedBatchAction['handler'];
    description: HandlerDescribeResult | null;
    context: HandlerValidationContext;
    canonicalActions: readonly AppAction[];
    canonicalized: CanonicalizedBatchAction;
    index: number;
    options: ExecuteAppActionBatchOptions | undefined;
}): string | null {
    if (!input.options?.requireCompensation) {
        return null;
    }
    const uncompensable = uncompensableActionRefusal({
        action: input.action,
        handler: input.handler,
        description: input.description,
        context: input.context,
        options: input.options,
    });
    if (uncompensable) {
        return uncompensable;
    }
    const inverseAction = input.description?.inverseAction;
    if (!inverseAction) {
        return null;
    }
    return compensationGuardRefusal({
        action: input.action,
        inverseAction,
        canonicalActions: input.canonicalActions,
        index: input.index,
        options: input.options,
    });
}

function commandEnvelope(input: {
    action: AppAction;
    canonicalized: CanonicalizedBatchAction;
    description: HandlerDescribeResult | null;
    options: ExecuteAppActionBatchOptions | undefined;
}): { action: AppAction; envelope: VersionedCommandEnvelope } {
    if (input.canonicalized.suppliedEnvelope) {
        return { action: input.action, envelope: input.canonicalized.suppliedEnvelope };
    }
    return createExecutionCommandEnvelope({
        action: input.action,
        applicationAssignedIds: input.canonicalized.applicationAssignedIds,
        expectedEffect: input.description?.label ?? input.action.type,
        options: input.options,
    });
}

function prepareActionBatchCommands(input: {
    canonicalizedActions: readonly CanonicalizedBatchAction[];
    recordedRedos: ReadonlyMap<AppAction, HandlerValidationContext['recordedRedo']>;
    undoEntryIds: readonly string[] | undefined;
    options: ExecuteAppActionBatchOptions | undefined;
}): { status: 'ready'; preparedActions: PreparedBatchAction[] } | { status: 'rejected'; reason: string } {
    const canonicalActions = input.canonicalizedActions.map((candidate) => candidate.action);
    const preparedActions: PreparedBatchAction[] = [];
    for (const [index, canonicalized] of input.canonicalizedActions.entries()) {
        const { handler } = canonicalized;
        const action = canonicalized.action;
        let context: HandlerValidationContext = {
            actions: canonicalActions,
            actionIndex: index,
            signal: input.options?.signal,
        };
        const recordedRedo = input.recordedRedos.get(canonicalized.requestedAction);
        if (recordedRedo) {
            context = { ...context, recordedRedo };
        }
        const described = describeBatchAction(action, handler, context);
        if (described.status === 'rejected') {
            return { status: 'rejected', reason: described.reason };
        }
        const description = described.description;
        const refusal = compensationRefusal({
            action,
            handler,
            description,
            context,
            canonicalActions,
            canonicalized,
            index,
            options: input.options,
        });
        if (refusal) {
            return { status: 'rejected', reason: refusal };
        }
        const command = commandEnvelope({ action, canonicalized, description, options: input.options });
        preparedActions.push({
            action: command.action,
            requestedAction: canonicalized.requestedAction,
            afterAbort: null,
            afterCommit: null,
            afterAmbiguousCommit: null,
            postCommitEffect: null,
            commitValidation: null,
            rebindDeviceHistory: captureDeviceHistoryRebind(canonicalized.requestedAction, input.undoEntryIds?.[index]),
            requiresAbortCompensation: handler.requiresAbortCompensation ?? true,
            handler,
            description,
            envelope: command.envelope,
            label: description?.label ?? action.type,
        });
    }
    return { status: 'ready', preparedActions };
}

type ReadyBatchValidation = Extract<CommandBatchValidationPreparation, { status: 'ready' }> | null;

function captureRecordedRedos(
    actions: readonly AppAction[],
    options: ExecuteAppActionBatchOptions | undefined
): Map<AppAction, HandlerValidationContext['recordedRedo']> {
    const recordedRedos = new Map<AppAction, HandlerValidationContext['recordedRedo']>();
    if (options?.skipUndo) {
        for (const action of actions) {
            const replay = captureRecordedRedoContext(action);
            if (replay) {
                recordedRedos.set(action, replay);
            }
        }
    }
    return recordedRedos;
}

function preExecutionValidationRejection(
    options: ExecuteAppActionBatchOptions | undefined
): ExecuteAppActionBatchResult | null {
    try {
        const preExecutionFailure = options?.preExecutionValidation?.() ?? null;
        if (preExecutionFailure) {
            return { status: 'conflicted', reason: preExecutionFailure, actions: [] };
        }
        return null;
    } catch (error) {
        return {
            status: 'rejected',
            reason: `Command batch validation failed: ${failureReason(error)}`,
            actions: [],
        };
    }
}

function resolveBatchValidation(
    options: ExecuteAppActionBatchOptions | undefined
): { status: 'ready'; batchValidation: ReadyBatchValidation } | { status: 'rejected'; reason: string } {
    try {
        const preparedValidation = options?.prepareValidation?.();
        if (preparedValidation?.status === 'rejected') {
            return { status: 'rejected', reason: preparedValidation.reason };
        }
        return { status: 'ready', batchValidation: preparedValidation ?? null };
    } catch (error) {
        return {
            status: 'rejected',
            reason: `Command batch preflight failed: ${failureReason(error)}`,
        };
    }
}

function productionBriefConflict(): ExecuteAppActionBatchResult {
    return { status: 'conflicted', reason: 'Action batch conflicts with locked production intent', actions: [] };
}

function rejectedResult(reason: string): ExecuteAppActionBatchResult {
    return { status: 'rejected', reason, actions: [] };
}

export type PreparedAppActionBatch = {
    preparedActions: PreparedBatchAction[];
    batchValidation: ReadyBatchValidation;
    productionBriefAdmission: ReturnType<typeof productionBriefAdmissionPort.capture>;
};

function initialBatchRejection(input: {
    actions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
}): ExecuteAppActionBatchResult | null {
    if (input.actions.length === 0) {
        return { status: 'no-op', actions: [] };
    }
    if (input.options?.commandEnvelopes && input.options.commandEnvelopes.length !== input.actions.length) {
        return rejectedResult('Command envelope count does not match action count');
    }
    return null;
}

function executionGateOutcome(
    options: ExecuteAppActionBatchOptions | undefined,
    actionCount: number
): { kind: 'result'; result: ExecuteAppActionBatchResult } | { kind: 'ready'; batchValidation: ReadyBatchValidation } {
    const preExecutionRejection = preExecutionValidationRejection(options);
    if (preExecutionRejection) {
        return { kind: 'result', result: preExecutionRejection };
    }
    const validation = resolveBatchValidation(options);
    if (validation.status === 'rejected') {
        return { kind: 'result', result: rejectedResult(validation.reason) };
    }
    if (options?.shouldExecute && !options.shouldExecute()) {
        return {
            kind: 'result',
            result: { status: 'cancelled', reason: 'Batch execution authority was revoked', actions: [] },
        };
    }
    if (options?.commandEnvelopes && options.commandEnvelopes.length !== actionCount) {
        return { kind: 'result', result: rejectedResult('Command envelope count does not match the action batch') };
    }
    return { kind: 'ready', batchValidation: validation.batchValidation };
}

export async function prepareAppActionBatch(input: {
    actions: readonly AppAction[];
    options: ExecuteAppActionBatchOptions | undefined;
}): Promise<{ kind: 'result'; result: ExecuteAppActionBatchResult } | ({ kind: 'ready' } & PreparedAppActionBatch)> {
    const { undoEntryIds } = input.options ?? {};
    const recordedRedos = captureRecordedRedos(input.actions, input.options);
    const initialRejection = initialBatchRejection(input);
    if (initialRejection) {
        return { kind: 'result', result: initialRejection };
    }
    const admission = materializeAdmissionBatchActions({
        actions: input.actions,
        undoEntryIds,
        recordedRedos,
    });
    if (admission.status === 'rejected') {
        return { kind: 'result', result: rejectedResult(admission.reason) };
    }
    await waitForAutomergeSnapshotTransaction(input.options?.snapshotTransaction);
    const gate = executionGateOutcome(input.options, input.actions.length);
    if (gate.kind === 'result') {
        return gate;
    }
    // Canonicalization draws session-wide application defaults — the next track colour
    // leaves the shared palette here — so a batch the production brief already refuses is
    // turned away on its requested actions, before the loop can spend any of them.
    if (!productionBriefAdmissionPort.capture(input.actions).allowsCurrent()) {
        return { kind: 'result', result: productionBriefConflict() };
    }
    const canonicalized = canonicalizeRequestedBatchActions({
        actions: input.actions,
        options: input.options,
        admissionMaterializedActions: admission.materializedActions,
        recordedRedos,
    });
    if (canonicalized.status === 'rejected') {
        return { kind: 'result', result: rejectedResult(canonicalized.reason) };
    }
    const canonicalActions = canonicalized.canonicalizedActions.map((candidate) => candidate.action);
    const productionBriefAdmission = productionBriefAdmissionPort.capture(canonicalActions);
    if (!productionBriefAdmission.allowsCurrent()) {
        return { kind: 'result', result: productionBriefConflict() };
    }
    const prepared = prepareActionBatchCommands({
        canonicalizedActions: canonicalized.canonicalizedActions,
        recordedRedos,
        undoEntryIds,
        options: input.options,
    });
    if (prepared.status === 'rejected') {
        return { kind: 'result', result: rejectedResult(prepared.reason) };
    }
    if (prepared.preparedActions.length === 0) {
        return { kind: 'result', result: { status: 'no-op', actions: [] } };
    }
    const admitted = await admitPreparedBatchActions({
        preparedActions: prepared.preparedActions,
        options: input.options,
        undoEntryIds,
    });
    if (admitted.kind === 'result') {
        return admitted;
    }
    return {
        kind: 'ready',
        preparedActions: prepared.preparedActions,
        batchValidation: gate.batchValidation,
        productionBriefAdmission,
    };
}
