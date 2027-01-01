import { isYeastProcessorActionType, parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    isSameYeastCommandSnapshot,
    isYeastCommandScalarValue,
    readYeastCommandGrounding,
    readYeastDeviceControls,
} from '#/modules/Project/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { describeAgentRunHardLimit } from '../../models/AgentResourceLimits';
import { type AgentRun, type AgentRunWorkLease } from '../../models/AgentRun';
import { updateChatMessage } from '../../stores/chatStore';
import {
    type PendingAppActionConfirmation,
    updatePendingActionConfirmationStatus,
} from '../../stores/pendingActionConfirmationStore';
import { isJsonValue } from '../../validators/matchesJsonSchema';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { agentRunWorkLease } from '../agentRunWorkLease';
import { agentWorkBudget, type AgentWorkBudgetEstimate } from '../agentWorkBudget';
import { approvedProjectRevision } from '../approvedProjectRevision';
import { getPlannedActionAffectedIdsWithOwners } from '../getPlannedActionAffectedIdsWithOwners';
import { getProjectContext } from '../getProjectContext';
import { readRetiredRuntimeActionRefusal } from '../readRetiredRuntimeActionRefusal';
import { validateAgentRiskApproval } from '../validateAgentRiskApproval';

import { agentRunExecutionSettlement } from './agentRunExecutionSettlement';
import { confirmationTerminalSettlement } from './confirmationTerminalSettlement';
import { type CommandVerifiedBatchReceipt } from './confirmedBatchOutcomeSupport';
import { getRenderReceiptAdmissionFailure } from './getRenderReceiptAdmissionFailure';
import { readApprovedProtectionFailure } from './readApprovedProtectionFailure';

type BeginConfirmedCommandExecutionInput = {
    confirmation: PendingAppActionConfirmation;
    priorVerifiedBatchReceipt: CommandVerifiedBatchReceipt | null;
    recoveringPendingEffects: boolean;
};

type CommandBudgetReconciliation = { attemptId: string; estimates: AgentWorkBudgetEstimate[] };

type BeginConfirmedCommandExecutionResult =
    | {
          status: 'settled';
          result: ReturnType<typeof confirmationTerminalSettlement.failApprovalPreflight>;
      }
    | {
          status: 'ready';
          confirmation: PendingAppActionConfirmation;
          commandBatch: NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>;
          approvedBatchId: string;
          trackedWorkLease: AgentRunWorkLease | null;
          commandBudget: CommandBudgetReconciliation | null;
          priorVerifiedBatchReceipt: CommandVerifiedBatchReceipt | null;
          recoveringPendingEffects: boolean;
      };

function getProtectedAffectedIds(
    actions: readonly PendingAppActionConfirmation['actions'][number][],
    protectedTargets: readonly PendingAppActionConfirmation['protectedUnchanged'][number][]
): string[] {
    if (protectedTargets.length === 0) {
        return [];
    }
    const context = getProjectContext();
    const protectedIds = new Set(protectedTargets.map((target) => target.id));
    return [
        ...new Set(
            actions
                .flatMap((action) => getPlannedActionAffectedIdsWithOwners(action, context))
                .filter((id) => protectedIds.has(id))
        ),
    ];
}

type ApprovalPreflightFailure = {
    reason: string;
    stale: boolean;
};

function getApprovalPreflightFailure(
    confirmation: PendingAppActionConfirmation,
    run: AgentRun | null
): ApprovalPreflightFailure | null {
    const approved = confirmation.approvalSnapshot;
    if (!approved.commandBatch) {
        return { reason: 'The confirmation has no approved command batch.', stale: false };
    }
    const retiredActionRefusal = readRetiredRuntimeActionRefusal({
        actions: confirmation.actions,
        approvalActions: approved.actions,
    });
    if (retiredActionRefusal !== null) {
        return { reason: retiredActionRefusal, stale: false };
    }
    if (!approved.agentApproval) {
        return { reason: 'The command batch has no exact risk approval binding.', stale: false };
    }
    const currentRevision = approvedProjectRevision.readValidationRevision(confirmation.projectRevision);
    const validation = validateAgentRiskApproval({
        approval: approved.agentApproval,
        commandBatch: approved.commandBatch,
        currentRevision,
    });
    if (validation.status === 'invalid') {
        return { reason: validation.reason, stale: validation.stale };
    }
    const protectionFailure = readApprovedProtectionFailure(confirmation);
    if (protectionFailure !== null) {
        return { reason: protectionFailure, stale: true };
    }
    if (approved.protectedUnchanged.length > 0 && agentProjectRepairStateStore.value) {
        return {
            reason: 'The project needs repair before the objects the batch targets can be checked against its protections.',
            stale: true,
        };
    }
    const protectedAffectedIds = getProtectedAffectedIds(confirmation.actions, approved.protectedUnchanged);
    if (protectedAffectedIds.length > 0) {
        return {
            reason: `The executable action batch targets protected IDs: ${protectedAffectedIds.join(', ')}.`,
            stale: false,
        };
    }

    const currentApproval = JSON.stringify({
        actions: confirmation.actions,
        actionLabels: confirmation.actionLabels,
        protectedUnchanged: confirmation.protectedUnchanged,
    });
    const immutableApproval = JSON.stringify({
        actions: approved.actions,
        actionLabels: approved.actionLabels,
        protectedUnchanged: approved.protectedUnchanged,
    });
    if (currentApproval !== immutableApproval) {
        return { reason: 'The executable action batch no longer matches the approved proposal.', stale: false };
    }

    const approvedProtectedAffectedIds = getProtectedAffectedIds(approved.actions, approved.protectedUnchanged);
    if (approvedProtectedAffectedIds.length > 0) {
        return {
            reason: `The approved action batch targets protected IDs: ${approvedProtectedAffectedIds.join(', ')}.`,
            stale: false,
        };
    }

    // Checked before any work is reserved or claimed, so the live side of the receipt's binding is
    // the run itself rather than a lease this flight has yet to take.
    return getRenderReceiptAdmissionFailure({
        runId: confirmation.runId,
        liveRun: run ? { runId: run.runId, cancellationGeneration: run.cancellation.generation } : null,
        actions: approved.actions,
    });
}

function settleApprovalPreflightRejection(
    confirmation: PendingAppActionConfirmation,
    failure: ApprovalPreflightFailure
): BeginConfirmedCommandExecutionResult {
    // Both preflight guards detect the same event — a confirmed proposal whose
    // project moved on after it was created — so whichever guard fires first
    // settles it identically: `invalidated` with the actionable instruction.
    // The guard's own reason stays on the internal result and in the logs.
    return {
        status: 'settled',
        result: failure.stale
            ? confirmationTerminalSettlement.invalidateForProjectChange(confirmation, failure.reason)
            : confirmationTerminalSettlement.failApprovalPreflight(confirmation, failure.reason, 'authorization'),
    };
}

type ConfirmedAction = PendingAppActionConfirmation['actions'][number];
type ConfirmedCommand = Extract<
    ReturnType<typeof parseVersionedCommandBatchEnvelope>,
    { status: 'valid' }
>['envelope']['commands'][number];
type YeastPair = {
    action: ConfirmedAction;
    payload: Record<string, unknown>;
    deviceId: string;
    approvedPayload: Record<string, unknown>;
    argumentsValue: Record<string, unknown>;
};

function matchesYeastId(value: unknown, approved: unknown, stored: unknown): value is string {
    return (
        typeof value === 'string' &&
        Boolean(value.trim()) &&
        !value.startsWith('$') &&
        value === approved &&
        value === stored
    );
}

function matchesYeastOperation(action: ConfirmedAction, approved: ConfirmedAction, command: ConfirmedCommand): boolean {
    return action.type === approved.type && action.type === command.operation;
}

function readMatchingYeastPair(
    action: ConfirmedAction | undefined,
    approvedAction: ConfirmedAction | undefined,
    command: ConfirmedCommand | undefined
): YeastPair | null {
    if (!action || !approvedAction || !command) {
        return null;
    }
    if (!matchesYeastOperation(action, approvedAction, command)) {
        return null;
    }
    const payload: unknown = 'payload' in action ? action.payload : undefined;
    const approvedPayload: unknown = 'payload' in approvedAction ? approvedAction.payload : undefined;
    const argumentsValue = command.arguments;
    if (!isRecord(payload) || !isRecord(approvedPayload) || !isRecord(argumentsValue)) {
        return null;
    }
    const deviceId: unknown = payload.deviceId;
    if (
        !matchesYeastId(deviceId, approvedPayload.deviceId, argumentsValue.deviceId) ||
        !matchesYeastId(payload.processorId, approvedPayload.processorId, argumentsValue.processorId)
    ) {
        return null;
    }
    return { action, payload, deviceId, approvedPayload, argumentsValue };
}

function matchesScalarValue(pair: YeastPair): boolean {
    const { payload, approvedPayload, argumentsValue } = pair;
    return (
        matchesYeastId(payload.paramId, approvedPayload.paramId, argumentsValue.paramId) &&
        typeof payload.value === 'number' &&
        Number.isFinite(payload.value) &&
        payload.value === approvedPayload.value &&
        payload.value === argumentsValue.value
    );
}

function matchesScalarGuard(pair: YeastPair): boolean {
    const { payload, approvedPayload, argumentsValue } = pair;
    if (typeof payload.expectedValuePresent !== 'boolean') {
        return false;
    }
    if (payload.expectedValuePresent) {
        if (typeof payload.expectedValue !== 'number' || !Number.isFinite(payload.expectedValue)) {
            return false;
        }
    } else if (payload.expectedValue !== undefined) {
        return false;
    }
    return (
        payload.expectedValuePresent === approvedPayload.expectedValuePresent &&
        payload.expectedValuePresent === argumentsValue.expectedValuePresent &&
        payload.expectedValue === approvedPayload.expectedValue &&
        payload.expectedValue === argumentsValue.expectedValue &&
        payload.deleteParameter === undefined &&
        approvedPayload.deleteParameter === undefined &&
        argumentsValue.deleteParameter === undefined
    );
}

function hasDenseJsonArrays(value: unknown): boolean {
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
            if (!Object.hasOwn(value, index) || !hasDenseJsonArrays(value[index])) {
                return false;
            }
        }
        return true;
    }
    if (isRecord(value)) {
        return Object.values(value).every(hasDenseJsonArrays);
    }
    return true;
}

function canonicalSerializedJson(value: unknown): string | undefined {
    return JSON.stringify(value, (_key, nested: unknown) => {
        if (!isRecord(nested)) {
            return nested;
        }
        const tag = Object.prototype.toString.call(nested);
        if (
            tag === '[object Number]' ||
            tag === '[object String]' ||
            tag === '[object Boolean]' ||
            tag === '[object BigInt]'
        ) {
            return nested;
        }
        return Object.fromEntries(
            Object.entries(nested).toSorted(([left], [right]) => {
                if (left < right) {
                    return -1;
                }
                if (left > right) {
                    return 1;
                }
                return 0;
            })
        );
    });
}

function includesYeastAction(
    action: ConfirmedAction | undefined,
    approvedAction: ConfirmedAction | undefined,
    command: ConfirmedCommand | undefined
): boolean {
    return (
        isYeastProcessorActionType(action?.type ?? '') ||
        isYeastProcessorActionType(approvedAction?.type ?? '') ||
        isYeastProcessorActionType(command?.operation ?? '')
    );
}

function isHumanizerScalarPairEffective(pair: YeastPair): boolean {
    if (pair.action.type !== 'setYeastProcessorParam') {
        return true;
    }
    const { processorId, paramId, value } = pair.action.payload;
    const rack = readYeastCommandGrounding(pair.deviceId);
    const matches = rack?.processors.filter((item) => item.snapshot.id === processorId) ?? [];
    if (matches.length !== 1 || !matches[0]) {
        return false;
    }
    const snapshot = matches[0].snapshot;
    if (snapshot.type !== 'humanizer') {
        return true;
    }
    return isYeastCommandScalarValue(snapshot.type, paramId, value, snapshot.params);
}

function matchesLiveYeastRemoval(pair: YeastPair): boolean {
    if (pair.action.type !== 'removeYeastProcessor') {
        return true;
    }
    const { processorId, expectedProcessor } = pair.action.payload;
    const rack = readYeastCommandGrounding(pair.deviceId);
    const matches = rack?.processors.filter((item) => item.snapshot.id === processorId) ?? [];
    return matches.length === 1 && isSameYeastCommandSnapshot(matches[0]?.snapshot, expectedProcessor);
}

function matchesYeastPayload(pair: YeastPair): boolean {
    const { payload, approvedPayload, argumentsValue } = pair;
    const serializedPayload = canonicalSerializedJson(payload);
    if (
        !isJsonValue(argumentsValue) ||
        !hasDenseJsonArrays(argumentsValue) ||
        serializedPayload !== canonicalSerializedJson(approvedPayload) ||
        serializedPayload !== canonicalSerializedJson(argumentsValue)
    ) {
        return false;
    }
    if (
        pair.action.type === 'removeYeastProcessor' &&
        (!isSameYeastCommandSnapshot(payload.expectedProcessor, approvedPayload.expectedProcessor) ||
            !isSameYeastCommandSnapshot(payload.expectedProcessor, argumentsValue.expectedProcessor))
    ) {
        return false;
    }
    return true;
}

function readYeastPairFailure(
    action: ConfirmedAction | undefined,
    approvedAction: ConfirmedAction | undefined,
    command: ConfirmedCommand | undefined
): string | null {
    const pair = readMatchingYeastPair(action, approvedAction, command);
    if (!pair) {
        return 'The executable Yeast command does not match the approved target.';
    }
    if (pair.action.type === 'setYeastProcessorParam' && (!matchesScalarValue(pair) || !matchesScalarGuard(pair))) {
        return 'The executable Yeast command does not match the approved target.';
    }
    if (!matchesYeastPayload(pair)) {
        return 'The executable Yeast command does not match the approved target.';
    }
    const owner = readYeastDeviceControls(pair.deviceId);
    if (!owner || owner.trackFrozen) {
        return 'The approved Yeast rack is unavailable or frozen.';
    }
    if (!matchesLiveYeastRemoval(pair)) {
        return 'The approved Yeast processor is unavailable or changed.';
    }
    if (!isHumanizerScalarPairEffective(pair)) {
        return 'The approved Yeast scalar cannot take effect in the saved rack.';
    }
    return null;
}

function readYeastPairingFailure(
    confirmation: PendingAppActionConfirmation,
    commands: readonly ConfirmedCommand[]
): string | null {
    const current = confirmation.actions;
    const approved = confirmation.approvalSnapshot.actions;
    const length = Math.max(current.length, approved.length, commands.length);
    for (let index = 0; index < length; index += 1) {
        const action = current[index];
        const approvedAction = approved[index];
        const command = commands[index];
        if (!includesYeastAction(action, approvedAction, command)) {
            continue;
        }
        const failure = readYeastPairFailure(action, approvedAction, command);
        if (failure !== null) {
            return failure;
        }
    }
    return null;
}

function parseConfirmedCommandBatch(
    confirmation: PendingAppActionConfirmation,
    commandBatch: NonNullable<PendingAppActionConfirmation['approvalSnapshot']['commandBatch']>,
    hasPriorVerifiedBatchReceipt: boolean
):
    | { status: 'settled'; result: ReturnType<typeof confirmationTerminalSettlement.failApprovalPreflight> }
    | {
          status: 'valid';
          envelope: Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
      } {
    const parsedCommandBatch = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsedCommandBatch.status === 'invalid') {
        return {
            status: 'settled',
            result: confirmationTerminalSettlement.failApprovalPreflight(
                confirmation,
                parsedCommandBatch.reason,
                'schema'
            ),
        };
    }
    if (!hasPriorVerifiedBatchReceipt) {
        const retiredCommandRefusal = readRetiredRuntimeActionRefusal({
            operations: parsedCommandBatch.envelope.commands,
        });
        if (retiredCommandRefusal !== null) {
            return {
                status: 'settled',
                result: confirmationTerminalSettlement.failApprovalPreflight(
                    confirmation,
                    retiredCommandRefusal,
                    'authorization'
                ),
            };
        }
        const pairingFailure = readYeastPairingFailure(confirmation, parsedCommandBatch.envelope.commands);
        if (pairingFailure !== null) {
            return {
                status: 'settled',
                result: confirmationTerminalSettlement.failApprovalPreflight(
                    confirmation,
                    pairingFailure,
                    'authorization'
                ),
            };
        }
    }
    return parsedCommandBatch;
}

export function beginConfirmedCommandExecution(
    input: BeginConfirmedCommandExecutionInput
): BeginConfirmedCommandExecutionResult {
    const { confirmation, priorVerifiedBatchReceipt, recoveringPendingEffects } = input;
    const hasPriorVerifiedBatchReceipt = priorVerifiedBatchReceipt !== null;
    const run = agentRunLifecycle.get(confirmation.runId);
    const approvalPreflightFailure = hasPriorVerifiedBatchReceipt
        ? null
        : getApprovalPreflightFailure(confirmation, run);
    if (approvalPreflightFailure) {
        return settleApprovalPreflightRejection(confirmation, approvalPreflightFailure);
    }

    const commandBatch = confirmation.approvalSnapshot.commandBatch;
    if (!commandBatch) {
        return {
            status: 'settled',
            result: confirmationTerminalSettlement.failApprovalPreflight(
                confirmation,
                'The confirmation has no approved command batch.',
                'authorization'
            ),
        };
    }
    const parsedCommandBatch = parseConfirmedCommandBatch(confirmation, commandBatch, hasPriorVerifiedBatchReceipt);
    if (parsedCommandBatch.status === 'settled') {
        return parsedCommandBatch;
    }
    let trackedWorkLease: AgentRunWorkLease | null = null;
    let commandBudget: CommandBudgetReconciliation | null = null;
    if (run) {
        const attemptId = `${parsedCommandBatch.envelope.batchId}:1`;
        const budgetReservation = hasPriorVerifiedBatchReceipt
            ? null
            : agentWorkBudget.reserveCommandWork({
                  runId: confirmation.runId,
                  envelope: parsedCommandBatch.envelope,
                  attemptId,
              });
        if (budgetReservation?.status === 'hard-limit-reached') {
            return {
                status: 'settled',
                result: confirmationTerminalSettlement.failApprovalPreflight(
                    confirmation,
                    describeAgentRunHardLimit(budgetReservation.reason, 'confirmed command work'),
                    'budget'
                ),
            };
        }
        if (!hasPriorVerifiedBatchReceipt) {
            const receiptIdentity = `command:${confirmation.runId}:${parsedCommandBatch.envelope.batchId}`;
            const leaseResult = agentRunWorkLease.claim({
                runId: confirmation.runId,
                workId: parsedCommandBatch.envelope.batchId,
                ownerKind: 'command',
                cleanupOwner: 'command-executor',
                idempotencyKey: parsedCommandBatch.envelope.idempotencyKey,
                receiptIdentity,
                idempotent: true,
                retriable: false,
            });
            if (leaseResult.status !== 'claimed') {
                return {
                    status: 'settled',
                    result: confirmationTerminalSettlement.failApprovalPreflight(
                        confirmation,
                        `The confirmed command work could not be claimed: ${leaseResult.status}`,
                        'conflict'
                    ),
                };
            }
            trackedWorkLease = leaseResult.lease;
        }
        if (budgetReservation) {
            commandBudget = { attemptId, estimates: budgetReservation.estimates };
        }
    }

    updatePendingActionConfirmationStatus({ confirmationId: confirmation.id, status: 'accepted' });
    agentRunExecutionSettlement.transitionToExecuting(confirmation);
    updateChatMessage(confirmation.assistantMessageId, {
        pendingActionConfirmationStatus: 'accepted',
        content: `Confirming:\n\n${confirmation.actionLabels.map((label) => `- ${label}`).join('\n')}`,
    });

    return {
        status: 'ready',
        confirmation,
        commandBatch,
        approvedBatchId: parsedCommandBatch.envelope.batchId,
        trackedWorkLease,
        commandBudget,
        priorVerifiedBatchReceipt,
        recoveringPendingEffects,
    };
}
