import type { Logger } from '#/infra/logger/types';
import type { captureMusicalContentBinding } from '#/modules/Project/useCases';
import type { CreativeRequestAuthority } from '../../models/CreativeInterpretation';
import type { IntentResult } from '../../models/IntentResult';
import type { MeasuredPreview } from '../../models/MeasuredPreview';
import type { MeasurementAdmitter } from '../../models/MeasurementBudget';
import type { MetricNativeLiteralUse } from '../../models/MetricGoalAdmission';
import type { ModelProviderResult, ModelProviderStreamIdentity } from '../../models/ModelProviderProtocol';
import type { PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import type { AnswerSuggestion } from '../../models/PlanningOutcome';
import type { PlanningProfile } from '../../models/PlanningProfile';
import type { PlanningRejectionEvidence } from '../../models/PlanningRejectionEvidence';
import type { PresetContext } from '../../models/PresetActions/Registry';
import type { RetainedCompilation } from '../../models/RetainedCompilation';
import type { StemImportPromptScope } from '../../models/StemImportCapability';
import type { ThreadContext } from '../../models/ThreadContext';
import type { ToolSchema } from '../../models/ToolDefinitions';
import type { WorkflowCapabilityId } from '../../models/WorkflowCapability';
import type { getPendingActionConfirmation } from '../../stores/pendingActionConfirmationStore';
import type { ToolCallResult } from '../../transformers/toolCallParser';
import type { admitProposalRefinement } from '../../validators/admitProposalRefinement';
import type { ApplicationOwnedToolLoopOutcome, runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import type { ArbitraryCommandListCompilation } from '../arbitraryCommandList/arbitraryCommandListTypes';
import type { buildAgentContext } from '../buildAgentContext';
import type { executeTransientOnsetRead } from '../executeTransientOnsetRead';
import type { getCompiledTransformTargetIds } from '../getCompiledTransformTargetIds';
import type { getProjectContext } from '../getProjectContext';
import type {
    ProviderAttemptAdmission,
    ProviderAttemptAdmissionResult,
} from '../llmOrchestration/planning/toolPlanningTypes';
import type { materializeTransformToolCalls } from '../materializeTransformToolCalls';
import type { MeasurementUnitProgress } from '../measureProjectUnit';
import type { MetricGoalState, MetricRequestAuthority } from '../metricGoalContractTypes';
import type { projectDeclarativeTransformSnapshot } from '../projectDeclarativeTransformSnapshot';

type PromptContext = ReturnType<typeof getProjectContext>;
type PlanningContext = ReturnType<typeof buildAgentContext>;

export type PromptPlanningInput = {
    prompt: string;
    context: PromptContext;
    preset?: { id: string; expectedContext: PresetContext };
    signal?: AbortSignal;
    projectRevision?: string;
    musicalContentBinding?: ReturnType<typeof captureMusicalContentBinding>;
    stemImportScope?: StemImportPromptScope;
    onProviderResult?: (result: ModelProviderResult) => void;
    streamIdentity?: Pick<ModelProviderStreamIdentity, 'runId' | 'requestId' | 'cancellationGeneration'>;
    onProviderAttempt?: (input: ProviderAttemptAdmission) => ProviderAttemptAdmissionResult;
    correction?: {
        creativeAuthority: CreativeRequestAuthority | null;
        rejectionEvidence?: PlanningRejectionEvidence;
    };
    providerPlanning?: 'enabled' | 'disabled';
    profile?: PlanningProfile;
    onMeasurementAttempt?: MeasurementAdmitter;
    /** Called as each initial render of a vibe run begins, naming its target and range group. */
    onVibeRunProgress?: (progress: MeasurementUnitProgress) => void;
    /** The chat thread's earlier turns, which the planner reads as its `thread_context` section. */
    thread?: ThreadContext | null;
    /** A suggestion an earlier answer offered, which the user asked to see proposed; the prompt is not read. */
    suggestion?: AnswerSuggestion;
    /**
     * Set only by the Prompt Bar's provider route: a request that plans a production brief or a list
     * needing more than one batch ends in a `chat-hand-off` outcome, materializing nothing, so the
     * Prompt Bar can run it in the agent chat instead.
     */
    chatHandOff?: true;
};

export type PromptPlanningAuthorities = {
    creativeAuthority: CreativeRequestAuthority | undefined;
    metricAuthority: MetricRequestAuthority | undefined;
};

export type PendingPromptConfirmation = NonNullable<ReturnType<typeof getPendingActionConfirmation>>;

export type PromptPlanningProposal = {
    outcome: Extract<ApplicationOwnedToolLoopOutcome, { status: 'complete' }>;
    providerProposal: NonNullable<IntentResult['providerProposal']> | null;
    proposedBatch: ToolCallResult | undefined;
    proposedConstraints: PerceptualConstraintReading;
    refinement: ReturnType<typeof admitProposalRefinement>;
    refinementFields: { refines?: string; requiresConfirmation?: boolean; removePendingCreations?: string[] };
    refinedCard: PendingPromptConfirmation | null;
    refinedProtections: PendingPromptConfirmation['approvalSnapshot']['protectionFacts'] | undefined;
    selectedCompilations: readonly RetainedCompilation[];
    adoptedRecipes: NonNullable<IntentResult['adoptedRecipes']>;
    measuredPreview: MeasuredPreview | null;
    inheritedMetricState: MetricGoalState | null;
    authorities: MetricRequestAuthority[];
    admittedMetricAuthority: MetricRequestAuthority | undefined;
    metricProofs: MetricGoalState['proofs'];
    refinedRequest: string | null;
    creativeAuthority: CreativeRequestAuthority | undefined;
    serializeMetricGoalState: (
        actions: IntentResult['actions'],
        steps?: MetricGoalState['steps'][number][],
        nativeLiteralUses?: readonly MetricNativeLiteralUse[]
    ) => string;
    applicationToolReceiptFields: Pick<IntentResult, 'applicationToolReceipts'>;
};

export type PromptMetricStateInput = {
    actions: IntentResult['actions'];
    steps: MetricGoalState['steps'][number][];
    authorities: MetricRequestAuthority[];
    metricProofs: MetricGoalState['proofs'];
    inheritedMetricState: MetricGoalState | null;
    nativeLiteralUses: readonly MetricNativeLiteralUse[];
    refinedRequest: string | null;
};

export type SerializePromptMetricState = (input: PromptMetricStateInput) => string;

export type PromptPlanningRun = {
    input: PromptPlanningInput;
    logger: Logger;
    prepared: PreparedPromptPlanning;
    serialize: SerializePromptMetricState;
    applicationToolReceiptFields: Pick<IntentResult, 'applicationToolReceipts'>;
};

export type PreparedPromptPlanning = {
    readonly: boolean;
    getPlanningSystemPrompt: () => string;
    buildPlanningContext: (receiptContext: string | null) => PlanningContext;
    initialPlanningContext: PlanningContext;
    offersBrief: boolean;
    providerToolSchemas: readonly ToolSchema[];
    terminalToolNames: ReadonlySet<string>;
    transformSnapshot: ReturnType<typeof projectDeclarativeTransformSnapshot> | null;
    transientRead: ReturnType<typeof executeTransientOnsetRead> | undefined;
    createMeasurement: () => Parameters<typeof runApplicationOwnedToolLoop>[0]['measurement'];
    authorities: PromptPlanningAuthorities;
};

export type PromptPlanningCompilation = {
    toolCalls: ToolCallResult[];
    firstBatch: Extract<ArbitraryCommandListCompilation, { status: 'accepted' }>;
    batchSchedule: IntentResult['batchSchedule'];
    compiledList: Extract<ArbitraryCommandListCompilation, { status: 'accepted' }>;
    workflowCapabilityId: WorkflowCapabilityId | undefined;
    transformCommands: ReturnType<typeof materializeTransformToolCalls>;
    transformTargetIds: ReturnType<typeof getCompiledTransformTargetIds>;
};
