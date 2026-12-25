import { type parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { toggleChatPanel } from '#/modules/WorkspaceShell/useCases';

import {
    AGENT_RUN_TERMINAL_PHASES,
    type AgentRunBudgets,
    type AgentRunGrants,
    type AgentRunScope,
} from '../models/AgentRun';
import { type PlannedIntentResult } from '../models/IntentResult';
import { getAgentPlanProposalIdentity } from '../transformers/normalizeAgentPlanProposal';

import { promptCommandPlanHelpers } from './agentRequestOrchestration/materializePromptCommandPlan';
import { agentRunLifecycle } from './agentRunLifecycle';
import { describeAgentRunPlanBoundRefusal } from './describeAgentRunPlanBoundRefusal';
import { notifyAiChange } from './notifyAiChange';
import { planAgentRun } from './planAgentRun';
import { getPlanningProviderSchemaContract } from './planningProviderSchema';
import { type PromptBarPlanAuthority, recordPromptBarRunPlan } from './recordPromptBarRunPlan';

export type PlanAndRecordPromptBarRunResult = 'recorded' | 'rejected' | 'needs-user-decision';

type PlanAndRecordPromptBarRunInput = {
    runId: string;
    prompt: string;
    actionLabels: readonly string[];
    metricGoalState: string | undefined;
    requiresConfirmation: boolean;
    plannedResult: PlannedIntentResult;
    envelope: Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
    authority: PromptBarPlanAuthority;
    revision: string;
    signal?: AbortSignal;
    transitionFailed: () => void;
    releasePlanOwnedStemResources: () => Promise<void>;
};

async function failPromptBarPlan(input: PlanAndRecordPromptBarRunInput, reason: string): Promise<'rejected'> {
    input.transitionFailed();
    await input.releasePlanOwnedStemResources();
    if (input.signal?.aborted !== true) {
        notifyAiChange(`Command not executed: ${reason}`, []);
    }
    return 'rejected';
}

async function pausePromptBarForDecision(input: {
    runId: string;
    revision: string;
    signal?: AbortSignal;
    plannedResult: PlannedIntentResult;
    budgets: AgentRunBudgets;
    scope: AgentRunScope;
    grants: AgentRunGrants;
    decision: Extract<ReturnType<typeof planAgentRun>, { status: 'needs-user-decision' }>['decision'];
    releasePlanOwnedStemResources: () => Promise<void>;
}): Promise<'rejected' | 'needs-user-decision'> {
    await input.releasePlanOwnedStemResources();
    const runAfterRelease = agentRunLifecycle.get(input.runId);
    if (
        input.signal?.aborted === true ||
        runAfterRelease === null ||
        AGENT_RUN_TERMINAL_PHASES.has(runAfterRelease.phase)
    ) {
        return 'rejected';
    }
    agentRunLifecycle.requireManualResume({
        runId: input.runId,
        reason: input.decision.reason,
        workIds: [],
    });
    agentRunLifecycle.recordDecision({
        runId: input.runId,
        decision: {
            decisionId: crypto.randomUUID(),
            capabilitySchemaIdentity: getPlanningProviderSchemaContract().identity,
            proposalIdentity: getAgentPlanProposalIdentity({
                actions: input.plannedResult.actions,
                providerProposal: input.plannedResult.providerProposal ?? null,
                scope: input.scope,
                grants: input.grants,
            }),
            budgets: input.budgets,
            revision: input.revision,
            scope: input.scope,
            grants: input.grants,
            alternatives: input.decision.alternatives,
            reason: input.decision.reason,
            selectedAlternativeId: null,
            resumeAttemptId: null,
        },
    });
    if (workspaceStore.value?.chatPanelOpen !== true) {
        toggleChatPanel();
    }
    notifyAiChange(`Decision required in the AI chat panel: ${input.decision.reason}`, []);
    return 'needs-user-decision';
}

/**
 * Validates the compiled Prompt Bar batch through `planAgentRun`, then records its plan, pauses it
 * for a user decision in the AI chat panel, or fails the run with the refusal notice.
 */
export async function planAndRecordPromptBarRun(
    input: PlanAndRecordPromptBarRunInput
): Promise<PlanAndRecordPromptBarRunResult> {
    const admittedRun = agentRunLifecycle.get(input.runId);
    if (!admittedRun) {
        throw new Error('Admitted prompt run disappeared before command planning.');
    }
    const commandIds = input.envelope.commands.map((command) => command.commandId);
    const planScope = promptCommandPlanHelpers.cloneScope(input.authority.scope);
    const planGrants = promptCommandPlanHelpers.cloneGrants(input.authority.grants);
    const plannedRun = planAgentRun({
        request: input.prompt,
        revision: input.revision,
        actions: input.plannedResult.actions,
        actionLabels: input.actionLabels,
        scope: planScope,
        grants: planGrants,
        budgets: admittedRun.budgets,
        requiresConfirmation: input.requiresConfirmation,
        metricGoalState: input.metricGoalState,
        applicationToolReceipts: input.plannedResult.applicationToolReceipts,
        initialBaselineRefusal: input.plannedResult.initialBaselineRefusal,
        batchSchedule: input.plannedResult.batchSchedule,
        terminalMeasurementSettlement: input.plannedResult.terminalMeasurementSettlement,
        providerProposal: input.plannedResult.providerProposal,
        providerKnownScope: promptCommandPlanHelpers.getProviderKnownScope(
            planScope,
            input.plannedResult.providerKnownTargetIds
        ),
        requireProviderProposal: input.plannedResult.executionMode === 'atomic',
        applicationAssignedTargetIds: promptCommandPlanHelpers.getApplicationAssignedTargetIds(input.envelope),
        readyAssetIds: promptCommandPlanHelpers.getApplicationReadyAssetIdsForPlan(
            input.runId,
            input.plannedResult.actions
        ),
    });
    if (plannedRun.status === 'rejected') {
        return failPromptBarPlan(input, plannedRun.reason);
    }
    if (plannedRun.status === 'needs-user-decision') {
        return pausePromptBarForDecision({
            runId: input.runId,
            revision: input.revision,
            signal: input.signal,
            plannedResult: input.plannedResult,
            budgets: admittedRun.budgets,
            scope: planScope,
            grants: planGrants,
            decision: plannedRun.decision,
            releasePlanOwnedStemResources: input.releasePlanOwnedStemResources,
        });
    }
    const planRefusal = recordPromptBarRunPlan({
        runId: input.runId,
        actionLabels: input.actionLabels,
        metricGoalState: input.metricGoalState,
        receipts: input.plannedResult.applicationToolReceipts,
        envelope: input.envelope,
        authority: input.authority,
        revision: input.revision,
        plan: {
            ...plannedRun.plan,
            commandIds,
            serializedBatchIdentity: input.envelope.idempotencyKey,
        },
    });
    if (planRefusal !== null) {
        return failPromptBarPlan(input, describeAgentRunPlanBoundRefusal(planRefusal));
    }
    agentRunLifecycle.recordBatch({
        runId: input.runId,
        batch: {
            batchId: input.envelope.batchId,
            commandIds,
            status: input.requiresConfirmation ? 'waiting-for-approval' : 'planned',
            receiptIdentity: null,
        },
    });
    return 'recorded';
}
