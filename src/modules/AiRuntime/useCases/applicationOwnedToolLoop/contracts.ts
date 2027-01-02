import { type captureMusicalContentBinding } from '#/modules/Project/useCases';

import { type AgentPlanProposal } from '../../models/AgentRun';
import { type AnalysisMeasureRead } from '../../models/AnalysisMeasureRead';
import { type PlanningAnswer } from '../../models/AnswerRespond';
import { APPLICATION_TOOL_RECEIPT_MAX_BYTES, type ApplicationToolReceipt } from '../../models/ApplicationOwnedTool';
import { type BriefCompileResult } from '../../models/BriefCompileResult';
import { type BriefMixIntent } from '../../models/BriefMixIntent';
import { type BriefMixAlternative } from '../../models/BriefReading';
import { type CommandBatchDecline } from '../../models/CommandBatchDecline';
import { type HostedProviderTurn, type HostedTurnHistory } from '../../models/HostedTurnHistory';
import { type MeasuredPreview } from '../../models/MeasuredPreview';
import { type MetricRecipeSource } from '../../models/MetricGoalAdmission';
import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextProductionBrief } from '../../models/ProjectContext';
import {
    type AdoptedRecipe,
    type CumulativePreview,
    type RetainedCommand,
    type RetainedCompilation,
} from '../../models/RetainedCompilation';
import { type HostedToolChoiceDirective } from '../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import { type ToolCallResult } from '../../transformers/toolCallParser';
import {
    type BRIEF_COMPILE_TOOL_NAME,
    type RECIPE_EXPANSION_TOOL_NAME,
    type TRANSFORM_COMPILE_TOOL_NAME,
} from '../agentToolCatalog';
import { type MusicalReadProof } from '../createMusicalReadPrerequisite';
import { type executeRecipeExpansion } from '../executeRecipeExpansion';
import { type executeTransformCompile } from '../executeTransformCompile';

export const APPLICATION_OWNED_TOOL_LOOP_LIMITS = {
    maxTurns: 4,
    maxCallsPerTurn: 4,
    maxTotalCalls: 8,
    maxReceiptBytesPerCall: APPLICATION_TOOL_RECEIPT_MAX_BYTES,
    maxReceiptBytesPerTurn: 32_768,
    maxTotalReceiptBytes: 65_536,
} as const;

export type ApplicationToolPlanningOutcome =
    | {
          status: 'complete';
          toolCalls: ToolCallResult[];
          proposal?: AgentPlanProposal | null;
          /** The provider's own record of this turn, kept so a later turn can replay it natively. */
          providerTurn?: HostedProviderTurn;
      }
    | { status: 'rejected'; reason: string; userFacingRefusal?: true };

export type CompleteApplicationToolPlanningOutcome = Extract<ApplicationToolPlanningOutcome, { status: 'complete' }>;

type TransformCompileResult = ReturnType<typeof executeTransformCompile>;
type RecipeExpansionResult = ReturnType<typeof executeRecipeExpansion>;

export type ApplicationOwnedToolLoopOutcome =
    | {
          status: 'complete';
          toolCalls: ToolCallResult[];
          /** The parsed decline when the run refused, so no caller parses the arguments again. */
          decline: CommandBatchDecline | null;
          /** The answer, its evidence resolved against this run's receipts, when the run answered. */
          answer: PlanningAnswer | null;
          /** The intents this run looked up in the command index, in the order it looked them up. */
          searchedIntents: string[];
          proposal: AgentPlanProposal | null;
          receipts: ApplicationToolReceipt[];
          musicalReadProof?: MusicalReadProof;
          turns: number;
          /** Every successful transform compilation, recipe expansion, preview, or brief compilation. */
          retainedCompilations: readonly RetainedCompilation[];
      }
    | {
          status: 'rejected';
          reason: string;
          userFacingRefusal?: true;
          receipts: ApplicationToolReceipt[];
          turns: number;
      };

export class ApplicationOwnedToolLoopRequestError extends Error {
    readonly receipts: readonly ApplicationToolReceipt[];
    readonly turns: number;
    readonly originalError: unknown;

    constructor(error: unknown, receipts: readonly ApplicationToolReceipt[], turns: number) {
        super(error instanceof Error ? error.message : String(error));
        this.name = error instanceof Error ? error.name : 'ApplicationOwnedToolLoopRequestError';
        this.receipts = structuredClone(receipts);
        this.turns = turns;
        this.originalError = error;
    }
}

export type ToolLoopLimits = Partial<Record<keyof typeof APPLICATION_OWNED_TOOL_LOOP_LIMITS, number>>;

export type MeasurementCallContext = {
    callId: string;
    turn: number;
    loopId: string;
    signal?: AbortSignal;
    retainedCompilations?: readonly RetainedCompilation[];
};

/** `ordinal` numbers this run's expansions from 1, so the batch-local names two of them mint never collide. */
export type RecipeExpansionCallContext = { callId: string; turn: number; ordinal: number };

export type RunApplicationOwnedToolLoopInput = {
    loopId: string;
    musicalContentBinding?: ReturnType<typeof captureMusicalContentBinding>;
    requestTurn: (input: {
        turn: number;
        receiptContext: string | null;
        /** Every earlier turn a hosted provider reported, ascending, for callers that replay them natively. */
        history: HostedTurnHistory;
        /** Set only after this run admitted the exact analysis catalog discovery receipt. */
        transientOnsetsDiscovered?: true;
        /** `receiptContext`'s header and what the run still allows, without the receipt JSON. */
        budgetNote: string;
        remaining: {
            turns: number;
            calls: number;
            receiptBytes: number;
        };
        /** Required terminal set on the final turn, otherwise auto. */
        directive: HostedToolChoiceDirective;
    }) => Promise<ApplicationToolPlanningOutcome>;
    terminalToolNames: ReadonlySet<string>;
    projectContext?: ProjectContext;
    signal?: AbortSignal;
    limits?: ToolLoopLimits;
    /** A caller whose local message carries receipts as text must admit that whole carrier. */
    textReceiptCharacterBudget?: number;
    /**
     * The measurement read. It renders the project offline, so the caller binds it to the run's
     * revision and the loop executes at most one call to it per turn. Without it the tool stays
     * unavailable to this run. A preview measurement also returns the commands it measured, which
     * the loop retains for adoption only when `revision` names the revision they were compiled at.
     */
    measurement?: {
        toolName: string;
        companionToolNames?: readonly string[];
        revision?: string;
        execute: (call: ToolCallResult, context: MeasurementCallContext) => Promise<AnalysisMeasureRead>;
    };
    /** Local source analysis; unlike measurement it never renders or retains commands. */
    transientOnsetRead?: {
        execute: (input: { call: ToolCallResult; callId: string; turn: number }) => Promise<ApplicationToolReceipt>;
    };
    transform?: {
        toolName: typeof TRANSFORM_COMPILE_TOOL_NAME;
        revision: string;
        execute: (call: ToolCallResult, context: MeasurementCallContext) => TransformCompileResult;
    };
    recipe?: {
        toolName: typeof RECIPE_EXPANSION_TOOL_NAME;
        revision: string;
        execute: (call: ToolCallResult, context: RecipeExpansionCallContext) => RecipeExpansionResult;
    };
    brief?: {
        toolName: typeof BRIEF_COMPILE_TOOL_NAME;
        revision: string;
        execute: (call: ToolCallResult, context: { callId: string; turn: number }) => BriefCompileResult;
    };
};

export type IdentifiedToolCall = { call: ToolCallResult; callId: string };

export type ExecutedRead = {
    receipt: ApplicationToolReceipt;
    commands: readonly RetainedCommand[] | null;
    recipe?: AdoptedRecipe | null;
    metricRecipe?: MetricRecipeSource;
    measuredPreview?: MeasuredPreview | null;
    cumulative?: CumulativePreview;
    briefChangeLines?: readonly string[] | null;
    composedBrief?: ProjectContextProductionBrief | null;
    mixIntent?: BriefMixIntent | null;
    mixAlternatives?: readonly BriefMixAlternative[];
    constraintReading?: PerceptualConstraintReading;
};
