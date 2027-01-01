import type { Logger } from '#/infra/logger/types';
import type { AgentDataCategory } from '../../../models/AgentDataPolicy';
import type { HostedTurnHistory } from '../../../models/HostedTurnHistory';
import type { RunnableAiBackend } from '../../../models/LlmOrchestrationTypes';
import type { ProviderAttemptCostEstimate } from '../../../models/ModelProviderBudgetEstimate';
import type {
    ModelProviderName,
    ModelProviderRequest,
    ModelProviderResult,
    ModelProviderSession,
    ModelProviderStreamIdentity,
} from '../../../models/ModelProviderProtocol';
import type { ToolSchema } from '../../../models/ToolDefinitions';
import type { LocalWorkflowGrounding } from '../../../models/WorkflowCapability';
import type {
    HostedToolChoiceDirective,
    HostedToolPlan,
} from '../../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import type { AnsweringTurn } from '../../../stores/answeringStatus';
import type { ToolPlanningOutcome } from '../../../transformers/toolCallParser';
import type { createModelProviderStreamWriter } from '../../createModelProviderStreamWriter';
import type { AdmittedProviderAttempt } from '../preSessionProviderResult';

/**
 * What one hosted turn replays: the run's first user message, the turns behind it, and the note
 * closing them, with any evidence category the message itself carries beyond the text every
 * request declares.
 */
export type HostedTurnRequest = {
    firstUserMessage: string;
    history: HostedTurnHistory;
    budgetNote: string;
    messageDataCategories?: readonly AgentDataCategory[];
    /** Application-owned catalog admission from this loop, never read from provider text. */
    transientOnsetsDiscovered?: true;
    /** The composed receipt text is complete before its bounded local rendering. */
    localReceiptContextComplete?: boolean;
    /** Application-selected ceiling; absent callers retain the configured planning budget. */
    maxOutputTokens?: number;
    /**
     * The caller answers a call whose schema the provider did not enforce, and whose arguments miss
     * it, with a correctable receipt of its own. Absent, such a call fails the attempt as before.
     */
    answersSchemaInvalidCalls?: true;
    /** Read-only Explain answer turn: local models may answer in Explain without planning edits. */
    readonlyAnswer?: true;
};

export type ProviderAttemptAdmission = {
    backend: RunnableAiBackend;
    provider: ModelProviderName;
    correlationId: string;
    request: ModelProviderRequest;
    estimatedTotalTokens: number;
    estimate: ProviderAttemptCostEstimate;
};

export type ProviderAttemptAdmissionResult = { status: 'admitted' } | { status: 'rejected'; reason: string };

export type ProviderStreamWriter = ReturnType<typeof createModelProviderStreamWriter>;

export type WaitForInference = <TResult>(inference: Promise<TResult>, signal?: AbortSignal) => Promise<TResult>;

export type ToolPlanningTurnArgs = [
    systemPrompt: string,
    userMessage: string,
    toolSchemas: readonly ToolSchema[],
    signal?: AbortSignal,
    toolSelectionPrompt?: string,
    onProviderResult?: (result: ModelProviderResult) => void,
    streamIdentity?: Pick<ModelProviderStreamIdentity, 'runId' | 'requestId' | 'cancellationGeneration'>,
    onProviderAttempt?: (input: ProviderAttemptAdmission) => ProviderAttemptAdmissionResult,
    directive?: HostedToolChoiceDirective,
    hostedTurn?: HostedTurnRequest,
    localUserMessage?: string,
    localWorkflowGrounding?: LocalWorkflowGrounding,
];

export type ToolPlanningTurnInput = {
    logger: Logger;
    answeringTurn: AnsweringTurn;
    args: ToolPlanningTurnArgs;
};

/** One planning turn's arguments, with its defaults applied, and the operations every stage uses. */
export type ToolPlanningTurn = {
    logger: Logger;
    answeringTurn: AnsweringTurn;
    systemPrompt: string;
    userMessage: string;
    toolSchemas: readonly ToolSchema[];
    signal?: AbortSignal;
    toolSelectionPrompt: string;
    onProviderResult?: (result: ModelProviderResult) => void;
    streamIdentity?: Pick<ModelProviderStreamIdentity, 'runId' | 'requestId' | 'cancellationGeneration'>;
    onProviderAttempt?: (input: ProviderAttemptAdmission) => ProviderAttemptAdmissionResult;
    directive: HostedToolChoiceDirective;
    hostedTurn?: HostedTurnRequest;
    localUserMessage: string;
    localWorkflowGrounding?: LocalWorkflowGrounding;
    failedBackends: Set<RunnableAiBackend>;
    waitForInference: WaitForInference;
    reportProviderResult: (result: ModelProviderResult) => void;
    readBackendModelId: (backend: RunnableAiBackend) => string;
    readProviderName: (backend: RunnableAiBackend) => ModelProviderName;
    settleReady: (backend: RunnableAiBackend) => void;
    settleRefusedAttempt: (backend: RunnableAiBackend) => void;
};

/** The provider use the turn owns, kept while an attempt may still fail partway through. */
export type ProviderAttemptState = {
    admittedAttempt: AdmittedProviderAttempt | null;
    providerSession: ModelProviderSession | null;
    providerSource: ProviderStreamWriter | null;
    providerSessionSettled: boolean;
    cloudToolPlan: HostedToolPlan | null;
};

export type PreparedProviderTurn = {
    providerName: ModelProviderName;
    providerRequest: ModelProviderRequest;
    providerTools: readonly ToolSchema[];
    strictHostedProposalWire: boolean;
    replayedTurn: HostedTurnRequest | undefined;
    providerSystemPrompt: string;
    providerUserMessage: string;
    providerSource: ProviderStreamWriter;
};

export type BackendAttemptResult = { kind: 'outcome'; outcome: ToolPlanningOutcome } | { kind: 'failed'; error: Error };

export type GeneratedProviderTurnOutcome =
    { kind: 'generated'; outcome: ToolPlanningOutcome } | { kind: 'refused'; outcome: ToolPlanningOutcome };

export type RecordedProviderTurnOutcome =
    { kind: 'outcome'; outcome: ToolPlanningOutcome } | { kind: 'rejected'; reason: string };
