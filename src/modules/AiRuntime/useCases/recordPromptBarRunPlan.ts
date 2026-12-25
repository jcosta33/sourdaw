import { type parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { workspaceStore } from '#/modules/WorkspaceShell/stores';
import { toggleChatPanel } from '#/modules/WorkspaceShell/useCases';

import { AGENT_RUN_TERMINAL_PHASES, type AgentRunGrants, type AgentRunPlan } from '../models/AgentRun';
import { type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { type PlannedIntentResult } from '../models/IntentResult';
import { getAgentPlanProposalIdentity } from '../transformers/normalizeAgentPlanProposal';
import { type AgentRunPlanBoundRefusal } from '../validators/readAgentRunPlanBoundRefusal';

import {
    cloneGrants,
    cloneScope,
    getApplicationAssignedTargetIds,
    getApplicationReadyAssetIdsForPlan,
    getProviderKnownScope,
} from './agentRequestOrchestration/materializePromptCommandPlan';
import { agentRunLifecycle } from './agentRunLifecycle';
import { describeAgentRunPlanBoundRefusal } from './describeAgentRunPlanBoundRefusal';
import { notifyAiChange } from './notifyAiChange';
import { planAgentRun } from './planAgentRun';
import { getPlanningProviderSchemaContract } from './planningProviderSchema';

type BeatRange = { readonly startBeat: number; readonly endBeat: number };

/** The compiled batch's scope and grants, which the run's plan copies. */
type PlanAuthority = {
    scope: {
        targetIds: readonly string[];
        targetRanges: readonly BeatRange[];
        protectedTargetIds: readonly string[];
        protectedRanges: readonly BeatRange[];
    };
    grants: Omit<AgentRunGrants, 'allowedOperationPrefixes'> & { allowedOperationPrefixes: readonly string[] };
};
type ParsedEnvelope = Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
/** The parsed batch envelope's identity and command ids, which the plan records. */
type PlannedEnvelope = Pick<ParsedEnvelope, 'idempotencyKey'> & {
    commands: readonly Pick<ParsedEnvelope['commands'][number], 'commandId'>[];
};

/**
 * Records the plan of the one batch a Prompt Bar request compiled, or returns the refusal naming the
 * plan collection it would carry past its bound, in which case nothing is written.
 */
export function recordPromptBarRunPlan(input: {
    runId: string;
    actionLabels: readonly string[];
    metricGoalState: string | undefined;
    receipts: ApplicationToolReceipt[] | undefined;
    envelope: PlannedEnvelope;
    authority: PlanAuthority;
    revision: string;
    plan?: AgentRunPlan;
}): AgentRunPlanBoundRefusal | null {
    const run = agentRunLifecycle.get(input.runId);
    if (!run) {
        throw new Error('Admitted prompt run disappeared before command planning.');
    }
    const { authority } = input;
    const record = {
        runId: input.runId,
        summary: input.actionLabels.join('\n'),
        metricGoalState: input.metricGoalState,
        applicationToolReceipts: input.receipts ?? [],
        commandIds: input.envelope.commands.map((command) => command.commandId),
        serializedBatchIdentity: input.envelope.idempotencyKey,
        revision: input.revision,
        scope: {
            targetIds: [...authority.scope.targetIds],
            targetRanges: authority.scope.targetRanges.map(({ startBeat, endBeat }) => ({ startBeat, endBeat })),
            protectedTargetIds: [...authority.scope.protectedTargetIds],
            protectedRanges: authority.scope.protectedRanges.map(({ startBeat, endBeat }) => ({ startBeat, endBeat })),
        },
        grants: {
            ...authority.grants,
            allowedOperationPrefixes: [...authority.grants.allowedOperationPrefixes],
        },
        budgets: run.budgets,
        ...(input.plan === undefined ? {} : { plan: input.plan }),
    };
    const refusal = agentRunLifecycle.admitPlan(record);
    if (refusal === null) {
        agentRunLifecycle.recordPlan(record);
    }
    return refusal;
}

export type PlanAndRecordPromptBarRunResult = 'recorded' | 'rejected' | 'needs-user-decision';

/**
 * Validates the compiled Prompt Bar batch through `planAgentRun`, then records its plan, pauses it
 * for a user decision in the AI chat panel, or fails the run with the refusal notice.
 */
export async function planAndRecordPromptBarRun(input: {
    runId: string;
    prompt: string;
    actionLabels: readonly string[];
    metricGoalState: string | undefined;
    requiresConfirmation: boolean;
    plannedResult: PlannedIntentResult;
    envelope: Extract<ReturnType<typeof parseVersionedCommandBatchEnvelope>, { status: 'valid' }>['envelope'];
    authority: PlanAuthority;
    revision: string;
    signal?: AbortSignal;
    transitionFailed: () => void;
    releasePlanOwnedStemResources: () => Promise<void>;
}): Promise<PlanAndRecordPromptBarRunResult> {
    const admittedRun = agentRunLifecycle.get(input.runId);
    if (!admittedRun) {
        throw new Error('Admitted prompt run disappeared before command planning.');
    }
    const commandIds = input.envelope.commands.map((command) => command.commandId);
    const planScope = cloneScope(input.authority.scope);
    const planGrants = cloneGrants(input.authority.grants);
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
        providerKnownScope: getProviderKnownScope(planScope, input.plannedResult.providerKnownTargetIds),
        requireProviderProposal: input.plannedResult.executionMode === 'atomic',
        applicationAssignedTargetIds: getApplicationAssignedTargetIds(input.envelope),
        readyAssetIds: getApplicationReadyAssetIdsForPlan(input.runId, input.plannedResult.actions),
    });
    if (plannedRun.status === 'rejected') {
        input.transitionFailed();
        await input.releasePlanOwnedStemResources();
        if (input.signal?.aborted !== true) {
            notifyAiChange(`Command not executed: ${plannedRun.reason}`, []);
        }
        return 'rejected';
    }
    if (plannedRun.status === 'needs-user-decision') {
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
            reason: plannedRun.decision.reason,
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
                    scope: planScope,
                    grants: planGrants,
                }),
                budgets: admittedRun.budgets,
                revision: input.revision,
                scope: planScope,
                grants: planGrants,
                alternatives: plannedRun.decision.alternatives,
                reason: plannedRun.decision.reason,
                selectedAlternativeId: null,
                resumeAttemptId: null,
            },
        });
        if (workspaceStore.value?.chatPanelOpen !== true) {
            toggleChatPanel();
        }
        notifyAiChange(`Decision required in the AI chat panel: ${plannedRun.decision.reason}`, []);
        return 'needs-user-decision';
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
        input.transitionFailed();
        await input.releasePlanOwnedStemResources();
        if (input.signal?.aborted !== true) {
            notifyAiChange(`Command not executed: ${describeAgentRunPlanBoundRefusal(planRefusal)}`, []);
        }
        return 'rejected';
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
