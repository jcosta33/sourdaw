import { type AgentExecutionMode, type AgentTrustCeiling } from '../../models/AgentExecutionMode';
import { type AgentRunCreationRefusalReason } from '../../models/AgentResourceLimits';
import { type AgentRunBudgets, type AgentRunDecisionResume, type AgentRunWorkLease } from '../../models/AgentRun';
import { type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type PlannedIntentResult } from '../../models/IntentResult';
import { type AiBackendPreference, type RunnableAiBackend } from '../../models/LlmOrchestrationTypes';
import { type AnswerSuggestion, type PlanningOutcome } from '../../models/PlanningOutcome';
import { type getProjectContext } from '../getProjectContext';

import { type executeImmediatePromptCommand } from './executeImmediatePromptCommand';
import { type refinedProposalSupersession } from './supersedeRefinedProposal';

export type PromptChatRequestOptions = {
    mode?: AgentExecutionMode;
    trustCeiling?: AgentTrustCeiling;
    budgets?: AgentRunBudgets;
    scope?: AgentRunDecisionResume['scope'];
    grants?: AgentRunDecisionResume['grants'];
    resume?: AgentRunDecisionResume;
    onResumedRunAdmitted?: (runId: string) => void;
    onResumedPlanAccepted?: () => void;
    /** An earlier answer's suggestion the user asked to see proposed; the planner compiles it without a provider. */
    suggestion?: AnswerSuggestion;
};

export type PromptChatRequestInput = {
    userText: string;
    requestedRoute: AiBackendPreference;
    backend: RunnableAiBackend | 'none';
    interactionMode: AgentExecutionMode;
    options: PromptChatRequestOptions | undefined;
};

export type AgentApplyReceipt = NonNullable<Awaited<ReturnType<typeof executeImmediatePromptCommand>>>;

export type PromptPlanResult = PlannedIntentResult;

export type PromptChatPlanContext = ReturnType<typeof getProjectContext>;

export type PromptRequestAdmission = {
    runId: string;
    planningReceiptIdentity: string;
    planningLease: AgentRunWorkLease;
    providerPlanning: boolean;
};

export type PromptRequestAdmissionResult =
    | { status: 'admitted'; admission: PromptRequestAdmission }
    | { status: 'hard-limit-reached'; reason: AgentRunCreationRefusalReason };

export type PromptRequestState = {
    assistantMessageId: string | null;
    planningLeaseSettled: boolean;
    commandExecutionSettlementWarning: string | null;
};

export type AdmittedRefinement = Extract<ReturnType<typeof refinedProposalSupersession.admit>, { status: 'admitted' }>;

export type PromptPlanRefusalCategory = 'authorization' | 'conflict' | 'resolution' | 'schema';

export type PromptPlanRefusalInput = {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    reason: string;
    category: PromptPlanRefusalCategory;
    actions: PromptPlanResult['actions'];
};

export type PromptPlanAdmissionInput = {
    request: PromptChatRequestInput;
    result: PromptPlanResult;
};

export type PromptPlanAdmissionDecision =
    | { status: 'refused'; reason: string; category: PromptPlanRefusalCategory }
    | { status: 'admitted'; refinement: AdmittedRefinement | null };

export type CompleteAnsweredPromptChatRunInput = {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    receipts: readonly ApplicationToolReceipt[];
    projectRevision: string;
    outcome: Extract<PlanningOutcome, { kind: 'answer' }>;
};

export type CompleteRevertedPromptChatRunInput = {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    releaseStop: () => void;
    state: PromptRequestState;
    outcome: Extract<PlanningOutcome, { kind: 'revert' }>;
};

export type DispatchPromptChatPlanInput = {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    /** Lets go of the chat's Stop, so a later Stop cancels nothing this request owns. */
    releaseStop: () => void;
    scheduleNextBatch: () => Promise<void>;
    state: PromptRequestState;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
    projectRevision: string;
};

export type ExecutePromptChatPlanActionsInput = {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    releaseStop: () => void;
    scheduleNextBatch: () => Promise<void>;
    state: PromptRequestState;
    context: PromptChatPlanContext;
    result: PromptPlanResult;
    projectRevision: string;
    refinement: AdmittedRefinement | null;
    interactionMode: Exclude<AgentExecutionMode, 'explain'>;
};

export type MapPromptChatFailureInput = {
    request: PromptChatRequestInput;
    admission: PromptRequestAdmission;
    aborter: AbortController;
    state: PromptRequestState;
    error: unknown;
};
