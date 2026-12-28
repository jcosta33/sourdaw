import { batchStoreUpdates, createStore } from '#/infra/store/createStore';

import { PENDING_ACTION_CONFIRMATION_RETENTION_POLICY } from '../../models/AgentRetentionPolicy';
import { hasExactAgentCommandBatchAuthority } from '../../validators/hasExactAgentCommandBatchAuthority';

import {
    replacePendingStemResourceLease,
    pendingActionResourceLeaseFits,
    registerPendingActionResourceLease,
    releaseAllPendingActionResourceLeases,
    releasePendingActionResourceLease,
    reportResourceReleaseFailure,
    retainRejectedPendingActionResource,
    retryDetachedPendingActionResourceCleanups,
} from './resourceLeases';

import type { AgentRunCommandBatchAuthority } from '../../models/AgentRun';
import type { BriefReadings } from '../../models/BriefReading';
import type { ChatActionConfirmationStatus, ChatActionFollowUpStatus } from '../../models/Chat';
import type { ExecutableRuntimeAction } from '../../models/ExecutableRuntimeAction';
import type { MeasuredPreview } from '../../models/MeasuredPreview';
import type { ProposalProtectionFacts } from '../../models/ProposalGroundingBasis';
import type { AdoptedRecipe } from '../../models/RetainedCompilation';
import type { SemanticCommandListMatchSelectorRecord } from '../../models/SemanticCommandList';
import type { VibeBatchValueChoice } from '../../models/VibeBatchValueChoice';
import type { WorkflowCapabilityId } from '../../models/WorkflowCapability';
import type {
    PendingActionApprovalSnapshot,
    PendingActionBatchPosition,
    PendingActionConfirmationState,
    PendingActionExecution,
    PendingActionProtectedObject,
    PendingActionResourceLease,
    PendingActionRisk,
    PendingActionSemanticDiff,
    PendingAgentRiskApproval,
    PendingAppActionConfirmation,
    PendingCommandBatch,
} from './types';

const MAX_CONFIRMATIONS = PENDING_ACTION_CONFIRMATION_RETENTION_POLICY.maxCount;

export const pendingActionConfirmationStore = createStore<PendingActionConfirmationState>({
    initialData: { confirmations: [] },
});

function clonePendingActionConfirmation(confirmation: PendingAppActionConfirmation): PendingAppActionConfirmation {
    return structuredClone(confirmation);
}

type ProposePendingActionConfirmationInput = {
    id: string;
    runId?: string;
    prompt: string;
    assistantMessageId: string;
    actions: ExecutableRuntimeAction[];
    actionLabels: string[];
    commandEnvelopes?: string[];
    commandBatch?: PendingCommandBatch;
    agentApproval?: PendingAgentRiskApproval;
    semanticDiff?: PendingActionSemanticDiff;
    affectedIds?: string[];
    protectedUnchanged?: PendingActionProtectedObject[];
    matchSelectorPredicates?: SemanticCommandListMatchSelectorRecord[];
    adoptedRecipes?: AdoptedRecipe[];
    measuredPreview?: MeasuredPreview;
    metricGoalState?: string;
    batchPosition?: PendingActionBatchPosition;
    protectionFacts?: ProposalProtectionFacts;
    briefReadings?: BriefReadings;
    vibeValueChoice?: VibeBatchValueChoice;
    plannedRunLines?: string[];
    keptDirectionActionIndexes?: number[];
    workflowCapabilityId?: WorkflowCapabilityId;
    risk?: PendingActionRisk;
    executionMode?: 'atomic';
    groupId?: string;
    groupLabel?: string;
    projectRevision: string;
    supersedes?: string | null;
    resourceLease?: PendingActionResourceLease;
};

function buildPendingActionApprovalSnapshot(
    input: ProposePendingActionConfirmationInput
): PendingActionApprovalSnapshot {
    const matchSelectorPredicates = input.matchSelectorPredicates && structuredClone(input.matchSelectorPredicates);
    const approvalSnapshot: PendingActionApprovalSnapshot = {
        actions: structuredClone(input.actions),
        actionLabels: structuredClone(input.actionLabels),
        commandEnvelopes: input.commandEnvelopes ? [...input.commandEnvelopes] : undefined,
        commandBatch: input.commandBatch ? structuredClone(input.commandBatch) : undefined,
        agentApproval: input.agentApproval ? structuredClone(input.agentApproval) : undefined,
        semanticDiff: input.semanticDiff ? structuredClone(input.semanticDiff) : undefined,
        protectedUnchanged: structuredClone(input.protectedUnchanged ?? []),
        matchSelectorPredicates,
        adoptedRecipes: input.adoptedRecipes && structuredClone(input.adoptedRecipes),
        measuredPreview: input.measuredPreview && structuredClone(input.measuredPreview),
        metricGoalState: input.metricGoalState,
        vibeValueChoice: structuredClone(input.vibeValueChoice),
        plannedRunLines: structuredClone(input.plannedRunLines),
        keptDirectionActionIndexes: structuredClone(input.keptDirectionActionIndexes),
        workflowCapabilityId: input.workflowCapabilityId,
    };
    assignOptionalPendingActionApprovalFields(approvalSnapshot, input);
    return approvalSnapshot;
}

function assignOptionalPendingActionApprovalFields(
    approvalSnapshot: PendingActionApprovalSnapshot,
    input: ProposePendingActionConfirmationInput
): void {
    if (input.batchPosition !== undefined) {
        approvalSnapshot.batchPosition = structuredClone(input.batchPosition);
    }
    if (input.protectionFacts !== undefined) {
        approvalSnapshot.protectionFacts = structuredClone(input.protectionFacts);
    }
    if (input.briefReadings !== undefined) {
        approvalSnapshot.briefReadings = structuredClone(input.briefReadings);
    }
}

function buildPendingActionConfirmation(
    input: ProposePendingActionConfirmationInput,
    approvalSnapshot: PendingActionApprovalSnapshot
): PendingAppActionConfirmation {
    return {
        kind: 'app_actions',
        id: input.id,
        runId: input.runId ?? input.assistantMessageId,
        prompt: input.prompt,
        assistantMessageId: input.assistantMessageId,
        actions: structuredClone(approvalSnapshot.actions),
        approvalSnapshot,
        executionMode: input.executionMode,
        groupId: input.groupId,
        groupLabel: input.groupLabel,
        actionLabels: structuredClone(approvalSnapshot.actionLabels),
        affectedIds: structuredClone(input.affectedIds ?? []),
        protectedUnchanged: structuredClone(approvalSnapshot.protectedUnchanged),
        risk: input.risk ? { level: input.risk.level, reason: input.risk.reason } : null,
        executedActions: [],
        status: 'proposed',
        error: null,
        followUpProjectRevision: null,
        followUpStatus: null,
        supersedes: input.supersedes ?? null,
        supersededBy: null,
        createdAt: Date.now(),
        resolvedAt: null,
        projectRevision: input.projectRevision,
    };
}

function storeProposedConfirmation(
    previous: readonly PendingAppActionConfirmation[],
    confirmation: PendingAppActionConfirmation
): void {
    const confirmationsWithNewEntry = [...previous, confirmation];
    const confirmations = confirmationsWithNewEntry.slice(-MAX_CONFIRMATIONS);
    const retainedIds = new Set(confirmations.map((entry) => entry.id));
    for (const evicted of confirmationsWithNewEntry) {
        if (!retainedIds.has(evicted.id)) {
            void releasePendingActionResourceLease(evicted.id).catch(reportResourceReleaseFailure);
        }
    }
    pendingActionConfirmationStore.set({ confirmations });
}

export function proposePendingActionConfirmation(
    input: ProposePendingActionConfirmationInput
): PendingAppActionConfirmation | null {
    retryDetachedPendingActionResourceCleanups();
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        if (input.resourceLease) {
            retainRejectedPendingActionResource(input.resourceLease);
        }
        return null;
    }
    if (input.resourceLease && !pendingActionResourceLeaseFits(input.resourceLease)) {
        retainRejectedPendingActionResource(input.resourceLease);
        return null;
    }
    const approvalSnapshot = buildPendingActionApprovalSnapshot(input);
    const confirmation = buildPendingActionConfirmation(input, approvalSnapshot);
    if (input.resourceLease) {
        registerPendingActionResourceLease(confirmation.id, input.resourceLease, confirmation.actions);
    }
    storeProposedConfirmation(state.confirmations, confirmation);
    return clonePendingActionConfirmation(confirmation);
}

type ReplacePreparedStemConfirmationInput = ProposePendingActionConfirmationInput & {
    expectedOriginal: PendingAppActionConfirmation;
    reason: string;
    commitRun: (replacement: PendingAppActionConfirmation) => void;
};

function preparedStemBytes(actions: ExecutableRuntimeAction[]): number | null {
    const stems = actions.flatMap((action) => (action.type === 'importStemSet' ? action.payload.stems : []));
    if (stems.length === 0) {
        return null;
    }
    const buffers = new Set<string>();
    const leases = new Set<string>();
    let bytes = 0;
    for (const stem of stems) {
        if (
            !stem.audioBufferId ||
            !stem.assetLeaseId ||
            !stem.assetHash ||
            buffers.has(stem.audioBufferId) ||
            leases.has(stem.assetLeaseId) ||
            !Number.isSafeInteger(stem.sourceBytes) ||
            stem.sourceBytes < 0 ||
            !Number.isSafeInteger(stem.decodedBytes) ||
            stem.decodedBytes < 0
        ) {
            return null;
        }
        buffers.add(stem.audioBufferId);
        leases.add(stem.assetLeaseId);
        bytes += stem.sourceBytes + stem.decodedBytes;
        if (!Number.isSafeInteger(bytes)) {
            return null;
        }
    }
    return bytes;
}

/** Transfer the exact pending resource owner while publishing both card states together. */
export function replacePreparedStemConfirmation(
    input: ReplacePreparedStemConfirmationInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    const original = state?.confirmations.find((candidate) => candidate.id === input.expectedOriginal.id);
    if (
        !state ||
        !original ||
        original.status !== 'proposed' ||
        original.supersededBy !== null ||
        original.runId !== input.runId ||
        input.supersedes !== original.id ||
        input.resourceLease !== undefined ||
        state.confirmations.some((candidate) => candidate.id === input.id) ||
        JSON.stringify(original.approvalSnapshot) !== JSON.stringify(input.expectedOriginal.approvalSnapshot) ||
        JSON.stringify(original.actions) !== JSON.stringify(original.approvalSnapshot.actions)
    ) {
        return null;
    }
    let nextOriginalIndex = 0;
    for (const action of input.actions) {
        const position = original.actions.findIndex(
            (candidate, index) => index >= nextOriginalIndex && JSON.stringify(candidate) === JSON.stringify(action)
        );
        if (position < 0) {
            return null;
        }
        nextOriginalIndex = position + 1;
    }
    const bytes = preparedStemBytes(original.actions);
    if (bytes === null) {
        return null;
    }
    const snapshot = buildPendingActionApprovalSnapshot(input);
    const replacement = buildPendingActionConfirmation(input, snapshot);
    const result = clonePendingActionConfirmation(replacement);
    const retired: PendingAppActionConfirmation = {
        ...original,
        status: 'invalidated',
        error: input.reason,
        supersededBy: replacement.id,
        resolvedAt: Date.now(),
    };
    const combined = [
        ...state.confirmations.map((candidate) => (candidate.id === original.id ? retired : candidate)),
        replacement,
    ];
    const confirmations =
        combined.length > MAX_CONFIRMATIONS ? combined.filter((candidate) => candidate.id !== original.id) : combined;
    const retainedIds = new Set(confirmations.map((candidate) => candidate.id));
    const originalStemCount = original.actions.flatMap((action) =>
        action.type === 'importStemSet' ? action.payload.stems : []
    ).length;
    const retainedStemCount = input.actions.flatMap((action) =>
        action.type === 'importStemSet' ? action.payload.stems : []
    ).length;
    const transfer = replacePendingStemResourceLease({
        sourceId: original.id,
        destinationId: replacement.id,
        expectedBytes: bytes,
        expectedActions: original.actions,
        retainedActions: input.actions,
        partitionRequired: retainedStemCount !== originalStemCount,
    });
    if (!transfer) {
        return null;
    }
    batchStoreUpdates(() => {
        let published = false;
        try {
            pendingActionConfirmationStore.set({ confirmations });
            published = true;
            input.commitRun(replacement);
        } catch (error) {
            if (published) {
                pendingActionConfirmationStore.set(state);
            }
            transfer.rollback();
            throw error;
        }
    });
    transfer.commit();
    for (const evicted of combined) {
        if (!retainedIds.has(evicted.id)) {
            void releasePendingActionResourceLease(evicted.id).catch(reportResourceReleaseFailure);
        }
    }
    return result;
}

export function getPendingActionConfirmation(confirmationId: string): PendingAppActionConfirmation | null {
    const confirmation = pendingActionConfirmationStore.value?.confirmations.find(
        (candidate) => candidate.id === confirmationId
    );
    return confirmation ? clonePendingActionConfirmation(confirmation) : null;
}

export function hasRetryableSectionRenderFollowUp(input: {
    authority: AgentRunCommandBatchAuthority;
    runId: string;
    batchId: string;
    commandId: string;
    committedRevision: string | null;
    serializedBatch: string;
}): boolean {
    if (input.committedRevision === null) {
        return false;
    }
    return (
        pendingActionConfirmationStore.value?.confirmations.some(
            (confirmation) =>
                (confirmation.status === 'executed' || confirmation.status === 'failed') &&
                confirmation.runId === input.runId &&
                confirmation.groupId === input.batchId &&
                confirmation.followUpStatus === 'retryable' &&
                confirmation.followUpProjectRevision === input.committedRevision &&
                confirmation.approvalSnapshot.commandBatch?.serialized === input.serializedBatch &&
                hasExactAgentCommandBatchAuthority(
                    input.authority,
                    confirmation.approvalSnapshot.commandBatch.authority
                ) &&
                confirmation.approvalSnapshot.actions.filter((action) => action.type === 'renderProjectSections')
                    .length === 1 &&
                confirmation.executedActions.filter(
                    (execution) =>
                        execution.actionType === 'renderProjectSections' &&
                        execution.commandId === input.commandId &&
                        execution.executionKind === 'project' &&
                        execution.outcome === 'committed-with-warning'
                ).length === 1
        ) ?? false
    );
}

type RefreshPendingActionConfirmationApprovalInput = {
    agentApproval: PendingAgentRiskApproval;
    commandBatch: PendingCommandBatch;
    commandEnvelopes: readonly string[];
    confirmationId: string;
    projectRevision: string;
};

export function refreshPendingActionConfirmationApproval(
    input: RefreshPendingActionConfirmationApprovalInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        return null;
    }
    const current = state.confirmations.find((confirmation) => confirmation.id === input.confirmationId);
    if (!current || current.status !== 'proposed') {
        return null;
    }
    const updated: PendingAppActionConfirmation = {
        ...current,
        approvalSnapshot: {
            ...current.approvalSnapshot,
            agentApproval: structuredClone(input.agentApproval),
            metricGoalState: input.agentApproval.metricGoalState ?? undefined,
            commandBatch: structuredClone(input.commandBatch),
            commandEnvelopes: [...input.commandEnvelopes],
        },
        error: null,
        projectRevision: input.projectRevision,
        resolvedAt: null,
        risk: {
            level: input.agentApproval.policy.risk,
            reason: input.agentApproval.policy.reasons.join(' ') || null,
        },
        status: 'proposed',
    };
    pendingActionConfirmationStore.set({
        confirmations: state.confirmations.map((confirmation) =>
            confirmation.id === input.confirmationId ? updated : confirmation
        ),
    });
    return clonePendingActionConfirmation(updated);
}

type RecordPendingActionExecutionInput = {
    confirmationId: string;
    execution: PendingActionExecution;
};

export function recordPendingActionExecution(
    input: RecordPendingActionExecutionInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        return null;
    }

    const current = state.confirmations.find((confirmation) => confirmation.id === input.confirmationId);
    if (!current) {
        return null;
    }

    const updated: PendingAppActionConfirmation = {
        ...current,
        executedActions: [...current.executedActions, structuredClone(input.execution)],
    };
    const confirmations = state.confirmations.map((confirmation) => {
        if (confirmation.id !== input.confirmationId) {
            return confirmation;
        }

        return updated;
    });

    pendingActionConfirmationStore.set({ confirmations });
    return clonePendingActionConfirmation(updated);
}

type ReplacePendingActionExecutionsInput = {
    confirmationId: string;
    executions: readonly PendingActionExecution[];
};

export function replacePendingActionExecutions(
    input: ReplacePendingActionExecutionsInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        return null;
    }
    const current = state.confirmations.find((confirmation) => confirmation.id === input.confirmationId);
    if (!current) {
        return null;
    }
    const updated: PendingAppActionConfirmation = {
        ...current,
        executedActions: input.executions.map((execution) => structuredClone(execution)),
    };
    pendingActionConfirmationStore.set({
        confirmations: state.confirmations.map((confirmation) =>
            confirmation.id === input.confirmationId ? updated : confirmation
        ),
    });
    return clonePendingActionConfirmation(updated);
}

type UpdatePendingActionConfirmationStatusInput = {
    confirmationId: string;
    status: ChatActionConfirmationStatus;
    error?: string;
};

export function updatePendingActionConfirmationStatus(
    input: UpdatePendingActionConfirmationStatusInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        return null;
    }

    const current = state.confirmations.find((confirmation) => confirmation.id === input.confirmationId);
    if (!current) {
        return null;
    }

    const updated: PendingAppActionConfirmation = {
        ...current,
        status: input.status,
        error: input.error ?? null,
        resolvedAt: input.status === 'proposed' || input.status === 'accepted' ? null : Date.now(),
    };
    const confirmations = state.confirmations.map((confirmation) => {
        if (confirmation.id !== input.confirmationId) {
            return confirmation;
        }

        return updated;
    });

    pendingActionConfirmationStore.set({ confirmations });
    return clonePendingActionConfirmation(updated);
}

type SupersedePendingActionConfirmationInput = {
    confirmationId: string;
    supersededBy: string;
    reason: string;
};

export /**
 * Retire a proposal a fresher one replaced. Only a live, never-superseded proposal can be
 * superseded: an accepted, executing, or settled confirmation owns resources and receipts whose
 * record a supersession would overwrite, and a second supersession would rewrite the first
 * replacement's identity out of the chain.
 */
function supersedePendingActionConfirmation(
    input: SupersedePendingActionConfirmationInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        return null;
    }
    const current = state.confirmations.find((confirmation) => confirmation.id === input.confirmationId);
    if (!current || current.status !== 'proposed' || current.supersededBy !== null) {
        return null;
    }
    const updated: PendingAppActionConfirmation = {
        ...current,
        status: 'invalidated',
        error: input.reason,
        supersededBy: input.supersededBy,
        resolvedAt: Date.now(),
    };
    pendingActionConfirmationStore.set({
        confirmations: state.confirmations.map((confirmation) =>
            confirmation.id === input.confirmationId ? updated : confirmation
        ),
    });
    return clonePendingActionConfirmation(updated);
}

type UpdatePendingActionFollowUpInput = {
    confirmationId: string;
    error?: string | null;
    failureKind?: 'retention-capacity' | null;
    projectRevision?: string | null;
    status: ChatActionFollowUpStatus;
};

export function updatePendingActionFollowUp(
    input: UpdatePendingActionFollowUpInput
): PendingAppActionConfirmation | null {
    const state = pendingActionConfirmationStore.value;
    if (!state) {
        return null;
    }
    const current = state.confirmations.find((confirmation) => confirmation.id === input.confirmationId);
    if (!current) {
        return null;
    }
    const updated: PendingAppActionConfirmation = {
        ...current,
        error: input.error === undefined ? current.error : input.error,
        followUpFailureKind: input.failureKind === undefined ? current.followUpFailureKind : input.failureKind,
        followUpProjectRevision:
            input.projectRevision === undefined ? current.followUpProjectRevision : input.projectRevision,
        followUpStatus: input.status,
    };
    pendingActionConfirmationStore.set({
        confirmations: state.confirmations.map((confirmation) =>
            confirmation.id === input.confirmationId ? updated : confirmation
        ),
    });
    return clonePendingActionConfirmation(updated);
}

export function clearPendingActionConfirmations(): void {
    releaseAllPendingActionResourceLeases();
    pendingActionConfirmationStore.set({ confirmations: [] });
}
