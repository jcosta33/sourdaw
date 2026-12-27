import { type captureMusicalContentBinding } from '#/modules/Project/useCases';
import { canonicalJson } from '#/utils/canonicalDigest';

import { type AgentPlanProposal } from '../models/AgentRun';
import { ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME } from '../models/AgentToolCatalogNames';
import { type AnalysisMeasureRead } from '../models/AnalysisMeasureRead';
import { type PlanningAnswer } from '../models/AnswerRespond';
import { APPLICATION_TOOL_RECEIPT_MAX_BYTES, type ApplicationToolReceipt } from '../models/ApplicationOwnedTool';
import { type BriefCompileResult } from '../models/BriefCompileResult';
import { type BriefMixIntent } from '../models/BriefMixIntent';
import { type BriefMixAlternative } from '../models/BriefReading';
import { type CommandBatchDecline } from '../models/CommandBatchDecline';
import {
    type HostedProviderTurn,
    type HostedTurnCall,
    type HostedTurnHistory,
    type HostedTurnRecord,
} from '../models/HostedTurnHistory';
import { type MeasuredPreview } from '../models/MeasuredPreview';
import { type MetricRecipeSource } from '../models/MetricGoalAdmission';
import { type PerceptualConstraintReading } from '../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextProductionBrief } from '../models/ProjectContext';
import {
    type AdoptedRecipe,
    type CumulativePreview,
    type RetainedCommand,
    type RetainedCommandSet,
    type RetainedCompilation,
} from '../models/RetainedCompilation';
import { type ToolArgumentSchemaViolation } from '../models/ToolCallResult';
import {
    AUTO_TOOL_CHOICE,
    type HostedToolChoiceDirective,
} from '../repositories/cloudLlm/cloudInference/hostedToolPlan';
import {
    admitTurnReadReceipts,
    boundReceipt,
    byteLength,
    failureReceipt,
    serializeReceiptContext,
    serializeRemainingBudgetNote,
} from '../services/applicationToolReceiptBudget';
import { extractAgentPlanProposal } from '../transformers/normalizeAgentPlanProposal';
import { parseAnswerRespond } from '../transformers/parseAnswerRespond';
import { parseCommandBatchDecline } from '../transformers/parseCommandBatchDecline';
import { type ToolCallResult } from '../transformers/toolCallParser';

import {
    AGENT_CAPABILITIES_TOOL_NAME,
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_DEVICE_MANIFEST_TOOL_NAME,
    ANSWER_RESPOND_TOOL_NAME,
    COMMAND_BATCH_DECLINE_TOOL_NAME,
    COMMAND_BATCH_PROPOSAL_TOOL_NAME,
    COMMAND_HISTORY_TOOL_NAME,
    getAgentToolCatalogSchemas,
    PROJECT_DISCOVERY_TOOL_NAME,
    PROJECT_QUERY_TOOL_NAME,
    PROJECT_RESOLVE_TOOL_NAME,
    RECIPE_DISCOVERY_TOOL_NAME,
    type BRIEF_COMPILE_TOOL_NAME,
    type RECIPE_EXPANSION_TOOL_NAME,
    type TRANSFORM_COMPILE_TOOL_NAME,
} from './agentToolCatalog';
import { createPassiveMusicalReadTracker, type MusicalReadProof } from './createMusicalReadPrerequisite';
import { executeSafeRead } from './executeApplicationReadTools';
import { type executeRecipeExpansion } from './executeRecipeExpansion';
import { type executeTransformCompile } from './executeTransformCompile';
import { formatReceiptContext } from './formatReceiptContext';
import { resolveAnswerRespond } from './resolveAnswerRespond';
import { validateCommandBatchProposal } from './validateCommandBatchProposal';
import { validateOneProposalPerTurn } from './validateOneProposalPerTurn';

export const APPLICATION_OWNED_TOOL_LOOP_LIMITS = {
    maxTurns: 4,
    maxCallsPerTurn: 4,
    maxTotalCalls: 8,
    maxReceiptBytesPerCall: APPLICATION_TOOL_RECEIPT_MAX_BYTES,
    maxReceiptBytesPerTurn: 32_768,
    maxTotalReceiptBytes: 65_536,
} as const;

const MAX_CALL_ID_LENGTH = 256;
/** What a provider's own call identifier may hold, across the dialects that return one. */
const PROVIDER_CALL_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;
/**
 * What a synthesised identifier may hold: the narrowest hosted pattern, Anthropic's
 * `tool_use.id`. A call the loop names is replayed under that name on every wire, so a
 * character one dialect refuses would strand the turn that carries it.
 */
const SYNTHESISED_CALL_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

type ApplicationToolPlanningOutcome =
    | {
          status: 'complete';
          toolCalls: ToolCallResult[];
          proposal?: AgentPlanProposal | null;
          /** The provider's own record of this turn, kept so a later turn can replay it natively. */
          providerTurn?: HostedProviderTurn;
      }
    | { status: 'rejected'; reason: string };

export type { ApplicationToolReceipt } from '../models/ApplicationOwnedTool';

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

type ToolLoopLimits = Partial<Record<keyof typeof APPLICATION_OWNED_TOOL_LOOP_LIMITS, number>>;

type MeasurementCallContext = {
    callId: string;
    turn: number;
    loopId: string;
    signal?: AbortSignal;
    retainedCompilations?: readonly RetainedCompilation[];
};

/** `ordinal` numbers this run's expansions from 1, so the batch-local names two of them mint never collide. */
type RecipeExpansionCallContext = { callId: string; turn: number; ordinal: number };

type RunApplicationOwnedToolLoopInput = {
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

type IdentifiedToolCall = { call: ToolCallResult; callId: string };

type ExecutedRead = {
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

type PreviewCompilation = Extract<RetainedCompilation, { kind: 'preview' }>;

function getMeasurementToolNames(measurement: RunApplicationOwnedToolLoopInput['measurement']): readonly string[] {
    return measurement === undefined ? [] : [measurement.toolName, ...(measurement.companionToolNames ?? [])];
}

function withCumulative(preview: PreviewCompilation, cumulative?: CumulativePreview): PreviewCompilation {
    return cumulative === undefined ? preview : { ...preview, cumulative };
}

function retainedCompilationOf(executed: ExecutedRead, retainable: RetainedCommandSet): RetainedCompilation {
    const { briefChangeLines, composedBrief, mixIntent, mixAlternatives, constraintReading } = executed;
    if (briefChangeLines && composedBrief && mixIntent) {
        const compiled: Extract<RetainedCompilation, { kind: 'brief' }> = {
            kind: 'brief',
            ...retainable,
            changeLines: briefChangeLines,
            brief: composedBrief,
            mixIntent,
        };
        if (mixAlternatives !== undefined) {
            compiled.mixAlternatives = mixAlternatives;
        }
        if (constraintReading !== undefined) {
            compiled.constraintReading = constraintReading;
        }
        return compiled;
    }
    if (executed.measuredPreview !== undefined && executed.measuredPreview !== null) {
        const { measuredPreview, cumulative } = executed;
        return withCumulative({ kind: 'preview', ...retainable, measuredPreview }, cumulative);
    }
    if (executed.recipe !== undefined && executed.recipe !== null) {
        return { kind: 'recipe', ...retainable, recipe: executed.recipe, metricRecipe: executed.metricRecipe };
    }
    return { kind: 'transform', ...retainable };
}

async function executeMeasurement(
    measurement: NonNullable<RunApplicationOwnedToolLoopInput['measurement']>,
    call: ToolCallResult,
    context: MeasurementCallContext
): Promise<ExecutedRead> {
    try {
        return await measurement.execute(call, context);
    } catch {
        return {
            commands: null,
            receipt: failureReceipt({
                callId: context.callId,
                toolName: call.name,
                turn: context.turn,
                code: 'tool-execution-failed',
                safeMessage: 'Measurement failed inside the application authority.',
                retryable: true,
            }),
        };
    }
}

async function executeSingleTurnRead(
    identified: IdentifiedToolCall,
    index: number,
    firstMeasurementIndex: number,
    measurementToolNames: readonly string[],
    input: {
        turn: number;
        loopId: string;
        measurement: RunApplicationOwnedToolLoopInput['measurement'];
        transientOnsetRead: RunApplicationOwnedToolLoopInput['transientOnsetRead'];
        transform: RunApplicationOwnedToolLoopInput['transform'];
        recipe: RunApplicationOwnedToolLoopInput['recipe'];
        brief: RunApplicationOwnedToolLoopInput['brief'];
        nextRecipeOrdinal: () => number;
        retainedCompilations: readonly RetainedCompilation[];
        musicalContentBinding?: ReturnType<typeof captureMusicalContentBinding>;
        signal?: AbortSignal;
    }
): Promise<ExecutedRead> {
    const { call, callId } = identified;
    const { turn, measurement } = input;
    if (input.transientOnsetRead !== undefined && call.name === ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME) {
        try {
            const receipt = await input.transientOnsetRead.execute({ call, callId, turn });
            return { commands: null, receipt };
        } catch {
            return {
                commands: null,
                receipt: failureReceipt({
                    callId,
                    toolName: call.name,
                    turn,
                    code: 'tool-execution-failed',
                    safeMessage: 'Transient source read failed inside the application authority.',
                    retryable: true,
                }),
            };
        }
    }
    if (input.transform !== undefined && call.name === input.transform.toolName) {
        try {
            return input.transform.execute(call, { callId, turn, loopId: input.loopId, signal: input.signal });
        } catch {
            return {
                commands: null,
                receipt: failureReceipt({
                    callId,
                    toolName: call.name,
                    turn,
                    code: 'tool-execution-failed',
                    safeMessage: 'Transform compilation failed inside the application authority.',
                    retryable: false,
                }),
            };
        }
    }
    if (input.recipe !== undefined && call.name === input.recipe.toolName) {
        try {
            return input.recipe.execute(call, { callId, turn, ordinal: input.nextRecipeOrdinal() });
        } catch {
            return {
                commands: null,
                receipt: failureReceipt({
                    callId,
                    toolName: call.name,
                    turn,
                    code: 'tool-execution-failed',
                    safeMessage: 'Recipe expansion failed inside the application authority.',
                    retryable: false,
                }),
            };
        }
    }
    if (input.brief !== undefined && call.name === input.brief.toolName) {
        try {
            return input.brief.execute(call, { callId, turn });
        } catch {
            return {
                commands: null,
                receipt: failureReceipt({
                    callId,
                    toolName: call.name,
                    turn,
                    code: 'tool-execution-failed',
                    safeMessage: 'Brief compilation failed inside the application authority.',
                    retryable: false,
                }),
            };
        }
    }
    if (measurement === undefined || !measurementToolNames.includes(call.name)) {
        return { receipt: executeSafeRead(call, callId, turn, input.musicalContentBinding), commands: null };
    }
    if (index !== firstMeasurementIndex) {
        return {
            commands: null,
            receipt: failureReceipt({
                callId,
                toolName: call.name,
                turn,
                code: 'measure-per-turn-limit',
                safeMessage: 'Only one measurement runs per turn; request it again in a later turn.',
                retryable: true,
            }),
        };
    }
    return executeMeasurement(measurement, call, {
        callId,
        turn,
        loopId: input.loopId,
        signal: input.signal,
        retainedCompilations: input.retainedCompilations,
    });
}

function hasAdmittedTransientDiscovery(
    calls: readonly { call: ToolCallResult; callId: string }[],
    receipts: readonly ApplicationToolReceipt[]
): boolean {
    const canonical = getAgentToolCatalogSchemas().find(
        (schema) => schema.function.name === ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME
    );
    if (canonical === undefined) {
        return false;
    }
    return calls.some(({ call, callId }) => {
        if (
            call.name !== AGENT_CATALOG_DISCOVERY_TOOL_NAME ||
            call.arguments.category !== 'analysis' ||
            !Array.isArray(call.arguments.names) ||
            !call.arguments.names.includes(ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME)
        ) {
            return false;
        }
        const receipt = receipts.find((entry) => entry.callId === callId && entry.toolName === call.name);
        if (
            receipt?.status !== 'success' ||
            typeof receipt.data !== 'object' ||
            receipt.data === null ||
            Array.isArray(receipt.data)
        ) {
            return false;
        }
        const data = receipt.data as Record<string, unknown>;
        return (
            data.schema === 'sourdaw.agent-tool-catalog' &&
            data.schemaVersion === 1 &&
            data.category === 'analysis' &&
            Array.isArray(data.items) &&
            data.items.some((item: unknown) => canonicalJson(item) === canonicalJson(canonical))
        );
    });
}

function recordSearchedIntents(
    calls: readonly { call: ToolCallResult }[],
    receipts: readonly ApplicationToolReceipt[],
    searchedIntents: string[]
): void {
    for (const [index, receipt] of receipts.entries()) {
        const call = calls[index]?.call;
        if (call?.name !== AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME || receipt.status !== 'success') {
            continue;
        }
        const intent = call.arguments.intent;
        if (typeof intent === 'string' && intent.length > 0 && !searchedIntents.includes(intent)) {
            searchedIntents.push(intent);
        }
    }
}

type TerminalCallRejection = { status: 'rejected'; reason: string };
type ValidatedDecline = { status: 'accepted'; decline: CommandBatchDecline | null } | TerminalCallRejection;
type ValidatedAnswer = { status: 'accepted'; answer: PlanningAnswer | null } | TerminalCallRejection;
type ValidatedTerminalCalls =
    { status: 'accepted'; decline: CommandBatchDecline | null; answer: PlanningAnswer | null } | TerminalCallRejection;

function validateDeclineIsAlone(calls: readonly { call: ToolCallResult }[]): ValidatedDecline {
    const declineCalls = calls.filter(({ call }) => call.name === COMMAND_BATCH_DECLINE_TOOL_NAME);
    if (declineCalls.length === 0) {
        return { status: 'accepted', decline: null };
    }
    if (calls.length > 1) {
        return { status: 'rejected', reason: 'Provider combined a decline with another terminal call.' };
    }
    const parsed = parseCommandBatchDecline(declineCalls[0]!.call.arguments);
    return parsed.status === 'rejected'
        ? { status: 'rejected', reason: parsed.reason }
        : { status: 'accepted', decline: parsed.decline };
}

function validateAnswerIsAlone(
    calls: readonly { call: ToolCallResult }[],
    receipts: readonly ApplicationToolReceipt[],
    projectContext?: ProjectContext
): ValidatedAnswer {
    const answerCalls = calls.filter(({ call }) => call.name === ANSWER_RESPOND_TOOL_NAME);
    if (answerCalls.length === 0) {
        return { status: 'accepted', answer: null };
    }
    if (calls.length > 1) {
        return { status: 'rejected', reason: 'Provider combined an answer with another terminal call.' };
    }
    const parsed = parseAnswerRespond(answerCalls[0]!.call.arguments);
    if (parsed.status === 'rejected') {
        return parsed;
    }
    return resolveAnswerRespond(parsed.answer, receipts, projectContext);
}

function validateCatalogTerminalCalls(
    calls: readonly { call: ToolCallResult }[],
    retainedCompilations: ReadonlyMap<string, RetainedCompilation>,
    compilationRevisions: Readonly<Record<RetainedCompilation['kind'], string | undefined>>,
    receipts: readonly ApplicationToolReceipt[],
    projectContext?: ProjectContext
): ValidatedTerminalCalls {
    const declineValidation = validateDeclineIsAlone(calls);
    if (declineValidation.status === 'rejected') {
        return declineValidation;
    }
    const answerValidation = validateAnswerIsAlone(calls, receipts, projectContext);
    if (answerValidation.status === 'rejected') {
        return answerValidation;
    }
    const proposalCountRejection = validateOneProposalPerTurn(calls);
    if (proposalCountRejection !== null) {
        return { status: 'rejected', reason: proposalCountRejection };
    }
    for (const { call } of calls) {
        if (call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME) {
            continue;
        }
        const rejection = validateCommandBatchProposal(call, retainedCompilations);
        if (rejection !== null) {
            return { status: 'rejected', reason: rejection };
        }
        const references = call.arguments.compiledCallIds;
        if (
            Array.isArray(references) &&
            references.some((callId: unknown) => {
                const retained = typeof callId === 'string' ? retainedCompilations.get(callId) : undefined;
                return retained === undefined || retained.revision !== compilationRevisions[retained.kind];
            })
        ) {
            return {
                status: 'rejected',
                reason: 'Provider referenced a stale transform compilation or recipe expansion, or measured preview.',
            };
        }
    }
    return { status: 'accepted', decline: declineValidation.decline, answer: answerValidation.answer };
}

/** Drop strict-reply nulls on optional terminal proposal keys so downstream reads them as absent. */
function normalizeTerminalProposalCall(call: ToolCallResult): ToolCallResult {
    if (call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME) {
        return call;
    }
    const nullableKeys = ['refines', 'constraints'];
    if (Array.isArray(call.arguments.commands)) {
        nullableKeys.push('list', 'plan');
    }
    return {
        ...call,
        arguments: Object.fromEntries(
            Object.entries(call.arguments).filter(([key, value]) => !nullableKeys.includes(key) || value !== null)
        ),
    };
}

function isSchemaInvalid({ call }: IdentifiedToolCall): boolean {
    return call.argumentSchemaViolation !== undefined;
}

const SCHEMA_VIOLATION_KIND_TEXT: Readonly<Record<ToolArgumentSchemaViolation['kind'], string>> = {
    'missing-property': 'a required property is missing',
    'undeclared-property': 'the property is not declared',
    'invalid-value': 'the value does not match',
};

function describeArgumentSchemaViolation(toolName: string, violation: ToolArgumentSchemaViolation): string {
    const location = violation.path === '' ? 'the arguments root' : violation.path;
    return `${toolName} arguments do not match the advertised tool schema at ${location}: ${SCHEMA_VIOLATION_KIND_TEXT[violation.kind]}.`;
}

function resolveCallId(call: ToolCallResult, loopId: string, turn: number, index: number): string | null {
    if (call.id === undefined) {
        const synthesised = `${loopId}-${String(turn)}-${String(index)}`;
        return synthesised.length <= MAX_CALL_ID_LENGTH && SYNTHESISED_CALL_ID_PATTERN.test(synthesised)
            ? synthesised
            : null;
    }
    return call.id.length > 0 && call.id.length <= MAX_CALL_ID_LENGTH && PROVIDER_CALL_ID_PATTERN.test(call.id)
        ? call.id
        : null;
}

function toHostedTurnCalls(identifiedCalls: readonly IdentifiedToolCall[]): HostedTurnCall[] {
    return identifiedCalls.map(({ call, callId }) => ({ id: callId, name: call.name, arguments: call.arguments }));
}

function buildSafeReadToolNames(input: RunApplicationOwnedToolLoopInput): Set<string> {
    return new Set([
        PROJECT_QUERY_TOOL_NAME,
        PROJECT_DISCOVERY_TOOL_NAME,
        PROJECT_RESOLVE_TOOL_NAME,
        AGENT_CAPABILITIES_TOOL_NAME,
        AGENT_DEVICE_MANIFEST_TOOL_NAME,
        AGENT_CATALOG_DISCOVERY_TOOL_NAME,
        AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
        COMMAND_HISTORY_TOOL_NAME,
        RECIPE_DISCOVERY_TOOL_NAME,
        ...getMeasurementToolNames(input.measurement),
        ...(input.transientOnsetRead === undefined ? [] : [ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME]),
        ...(input.transform === undefined ? [] : [input.transform.toolName]),
        ...(input.recipe === undefined ? [] : [input.recipe.toolName]),
        ...(input.brief === undefined ? [] : [input.brief.toolName]),
    ]);
}

function identifyTurnCalls(
    toolCalls: readonly ToolCallResult[],
    loopId: string,
    turn: number,
    seenCallIds: Set<string>
): IdentifiedToolCall[] | null {
    const identifiedCalls: IdentifiedToolCall[] = [];
    for (const [index, call] of toolCalls.entries()) {
        const callId = resolveCallId(call, loopId, turn, index);
        if (callId === null || seenCallIds.has(callId)) {
            return null;
        }
        seenCallIds.add(callId);
        identifiedCalls.push({ call, callId });
    }
    return identifiedCalls;
}

function retainExecutedCompilations(
    executedReads: readonly ExecutedRead[],
    turnReceipts: readonly ApplicationToolReceipt[],
    retainedCompilations: Map<string, RetainedCompilation>
): void {
    for (const [index, executed] of executedReads.entries()) {
        const admitted = turnReceipts[index];
        if (
            executed.commands === null ||
            executed.commands === undefined ||
            admitted?.status !== 'success' ||
            admitted.revision === null ||
            admitted.callId !== executed.receipt.callId ||
            (executed.composedBrief !== undefined &&
                executed.composedBrief !== null &&
                (executed.mixIntent === undefined || executed.mixIntent === null))
        ) {
            continue;
        }
        retainedCompilations.set(
            admitted.callId,
            retainedCompilationOf(executed, {
                callId: admitted.callId,
                revision: admitted.revision,
                commands: executed.commands,
            })
        );
    }
}

export async function runApplicationOwnedToolLoop(
    input: RunApplicationOwnedToolLoopInput
): Promise<ApplicationOwnedToolLoopOutcome> {
    const limits = { ...APPLICATION_OWNED_TOOL_LOOP_LIMITS, ...input.limits };
    const receipts: ApplicationToolReceipt[] = [];
    const seenCallIds = new Set<string>();
    const retainedCompilations = new Map<string, RetainedCompilation>();
    const searchedIntents: string[] = [];
    const history: HostedTurnRecord[] = [];
    const safeReadToolNames = buildSafeReadToolNames(input);
    const musicalTracker =
        input.musicalContentBinding === undefined ? null : createPassiveMusicalReadTracker(input.musicalContentBinding);
    const measurementToolNames = getMeasurementToolNames(input.measurement);
    const compilationRevisions: Readonly<Record<RetainedCompilation['kind'], string | undefined>> = {
        transform: input.transform?.revision,
        recipe: input.recipe?.revision,
        preview: input.measurement?.revision,
        brief: input.brief?.revision,
    };

    let recipeExpansionCount = 0;
    const nextRecipeOrdinal = (): number => {
        recipeExpansionCount += 1;
        return recipeExpansionCount;
    };
    let totalCalls = 0;
    let totalReceiptBytes = 0;
    let receiptContext: string | null = null;
    let transientOnsetsDiscovered = false;

    const schemaRefusalReceipt = (call: ToolCallResult, callId: string, turn: number): ApplicationToolReceipt =>
        boundReceipt(
            failureReceipt({
                callId,
                toolName: call.name,
                turn,
                code: 'invalid-tool-arguments',
                safeMessage:
                    call.argumentSchemaViolation === undefined
                        ? `${call.name} did not run: another call of this turn does not match its advertised tool schema.`
                        : describeArgumentSchemaViolation(call.name, call.argumentSchemaViolation),
                retryable: true,
            }),
            limits.maxReceiptBytesPerCall
        );

    const admitTurnReceipts = (
        turnReceipts: readonly ApplicationToolReceipt[],
        turn: number,
        outcome: Extract<ApplicationToolPlanningOutcome, { status: 'complete' }>,
        identifiedCalls: readonly IdentifiedToolCall[]
    ): { reason: string; receipts: ApplicationToolReceipt[] } | null => {
        const overBudget = 'Application tool receipts exceeded the bounded context budget.';
        const turnBytes = byteLength(serializeReceiptContext(turnReceipts, turn));
        if (turnBytes > limits.maxReceiptBytesPerTurn || totalReceiptBytes + turnBytes > limits.maxTotalReceiptBytes) {
            return { reason: overBudget, receipts: [...receipts, ...turnReceipts] };
        }
        receipts.push(...turnReceipts);
        totalReceiptBytes += turnBytes;
        receiptContext = serializeReceiptContext(receipts, turn);
        if (byteLength(receiptContext) > limits.maxTotalReceiptBytes) {
            return { reason: overBudget, receipts };
        }
        if (input.textReceiptCharacterBudget !== undefined) {
            receiptContext = formatReceiptContext(receiptContext, turn, input.textReceiptCharacterBudget);
        }
        if (
            outcome.providerTurn === undefined &&
            input.textReceiptCharacterBudget !== undefined &&
            receiptContext.length > input.textReceiptCharacterBudget
        ) {
            return { reason: 'Application tool receipts exceeded the bounded text context budget.', receipts };
        }
        if (outcome.providerTurn !== undefined) {
            history.push({
                turn,
                provider: outcome.providerTurn.provider,
                assistantItems: outcome.providerTurn.assistantItems,
                calls: toHostedTurnCalls(identifiedCalls),
                receipts: [...turnReceipts],
            });
        }
        return null;
    };

    for (let turn = 1; turn <= limits.maxTurns; turn += 1) {
        if (input.signal?.aborted) {
            return {
                status: 'rejected',
                reason: 'Application-owned tool loop was cancelled.',
                receipts,
                turns: turn - 1,
            };
        }
        if (musicalTracker?.isStale()) {
            return {
                status: 'rejected',
                reason: 'Musical evidence is stale; start a fresh request.',
                receipts,
                turns: turn - 1,
            };
        }

        const isFinalTurn = turn === limits.maxTurns;
        const directive: HostedToolChoiceDirective = isFinalTurn
            ? { mode: 'required', toolNames: [...input.terminalToolNames] }
            : AUTO_TOOL_CHOICE;
        const remaining = {
            turns: limits.maxTurns - turn + 1,
            calls: limits.maxTotalCalls - totalCalls,
            receiptBytes: limits.maxTotalReceiptBytes - totalReceiptBytes,
        };
        const lastRecordedTurn = history.at(-1)?.turn;

        let outcome: ApplicationToolPlanningOutcome;
        try {
            outcome = await input.requestTurn({
                turn,
                receiptContext,
                history: [...history],
                ...(transientOnsetsDiscovered ? { transientOnsetsDiscovered: true as const } : {}),
                budgetNote:
                    lastRecordedTurn === undefined ? '' : serializeRemainingBudgetNote(lastRecordedTurn, remaining),
                remaining,
                directive,
            });
        } catch (error) {
            throw new ApplicationOwnedToolLoopRequestError(error, receipts, turn);
        }
        if (outcome.status === 'rejected') {
            return { ...outcome, receipts, turns: turn };
        }
        if (musicalTracker?.isStale()) {
            return {
                status: 'rejected',
                reason: 'Musical evidence is stale; start a fresh request.',
                receipts,
                turns: turn,
            };
        }
        if (input.signal?.aborted) {
            return { status: 'rejected', reason: 'Application-owned tool loop was cancelled.', receipts, turns: turn };
        }

        const identifiedCalls = identifyTurnCalls(outcome.toolCalls, input.loopId, turn, seenCallIds);
        if (identifiedCalls === null) {
            return {
                status: 'rejected',
                reason: 'Provider returned an invalid or duplicate tool-call identity.',
                receipts,
                turns: turn,
            };
        }
        if (identifiedCalls.length > limits.maxCallsPerTurn) {
            return {
                status: 'rejected',
                reason: 'Provider exceeded the application tool-call budget for one turn.',
                receipts,
                turns: turn,
            };
        }
        totalCalls += identifiedCalls.length;
        if (totalCalls > limits.maxTotalCalls) {
            return {
                status: 'rejected',
                reason: 'Provider exceeded the total application tool-call budget.',
                receipts,
                turns: turn,
            };
        }

        if (identifiedCalls.some(isSchemaInvalid)) {
            if (isFinalTurn) {
                return {
                    status: 'rejected',
                    reason: 'Provider tool arguments missed the advertised contract on the final application tool-loop turn.',
                    receipts,
                    turns: turn,
                };
            }
            const refusals = identifiedCalls.map(({ call, callId }) => schemaRefusalReceipt(call, callId, turn));
            const refusalOverBudget = admitTurnReceipts(refusals, turn, outcome, identifiedCalls);
            if (refusalOverBudget !== null) {
                return { status: 'rejected', ...refusalOverBudget, turns: turn };
            }
            continue;
        }

        const safeReadCalls = identifiedCalls.filter(({ call }) => safeReadToolNames.has(call.name));
        const terminalCalls = identifiedCalls.filter(
            ({ call }) => !safeReadToolNames.has(call.name) && input.terminalToolNames.has(call.name)
        );
        if (safeReadCalls.length + terminalCalls.length !== outcome.toolCalls.length) {
            return {
                status: 'rejected',
                reason: 'Provider requested an unavailable application tool.',
                receipts,
                turns: turn,
            };
        }
        if (safeReadCalls.length > 0 && terminalCalls.length > 0) {
            return {
                status: 'rejected',
                reason: 'Provider mixed project reads with terminal action calls in one turn.',
                receipts,
                turns: turn,
            };
        }

        const terminalValidation = validateCatalogTerminalCalls(
            terminalCalls,
            retainedCompilations,
            compilationRevisions,
            receipts,
            input.projectContext
        );
        if (terminalValidation.status === 'rejected') {
            return { status: 'rejected', reason: terminalValidation.reason, receipts, turns: turn };
        }
        if (isFinalTurn && outcome.toolCalls.length === 0) {
            return {
                status: 'rejected',
                reason: 'Provider returned no tool call on the final application tool-loop turn.',
                receipts,
                turns: turn,
            };
        }
        if (isFinalTurn && safeReadCalls.length > 0) {
            return {
                status: 'rejected',
                reason: 'Provider returned a tool outside the required application tool-loop set.',
                receipts,
                turns: turn,
            };
        }
        if (terminalCalls.length > 0 || outcome.toolCalls.length === 0) {
            return {
                status: 'complete',
                toolCalls: terminalCalls.map(({ call }) => normalizeTerminalProposalCall(call)),
                decline: terminalValidation.decline,
                answer: terminalValidation.answer,
                searchedIntents: [...searchedIntents],
                proposal: outcome.proposal ?? extractAgentPlanProposal(outcome.toolCalls),
                receipts,
                turns: turn,
                retainedCompilations: [...retainedCompilations.values()],
                musicalReadProof: musicalTracker?.completed(),
            };
        }
        if (isFinalTurn) {
            return {
                status: 'rejected',
                reason: 'Provider exhausted the bounded application tool-loop turns.',
                receipts,
                turns: turn,
            };
        }

        const firstMeasurementIndex = safeReadCalls.findIndex(({ call }) => measurementToolNames.includes(call.name));
        const executedReads = await Promise.all(
            safeReadCalls.map((identified, index) =>
                executeSingleTurnRead(identified, index, firstMeasurementIndex, measurementToolNames, {
                    turn,
                    loopId: input.loopId,
                    measurement: input.measurement,
                    transientOnsetRead: input.transientOnsetRead,
                    transform: input.transform,
                    recipe: input.recipe,
                    brief: input.brief,
                    nextRecipeOrdinal,
                    retainedCompilations: [...retainedCompilations.values()],
                    musicalContentBinding: input.musicalContentBinding,
                    signal: input.signal,
                })
            )
        );
        const rawTurnReceipts = executedReads.map(({ receipt }) =>
            boundReceipt(receipt, limits.maxReceiptBytesPerCall)
        );
        if (input.signal?.aborted) {
            return { status: 'rejected', reason: 'Application-owned tool loop was cancelled.', receipts, turns: turn };
        }
        const turnReceipts = admitTurnReadReceipts({
            realReceipts: rawTurnReceipts,
            turn,
            totalReceiptBytesSoFar: totalReceiptBytes,
            maxReceiptBytesPerTurn: limits.maxReceiptBytesPerTurn,
            maxTotalReceiptBytes: limits.maxTotalReceiptBytes,
        });
        recordSearchedIntents(safeReadCalls, turnReceipts, searchedIntents);
        const overBudget = admitTurnReceipts(turnReceipts, turn, outcome, safeReadCalls);
        if (overBudget !== null) {
            return { status: 'rejected', ...overBudget, turns: turn };
        }
        transientOnsetsDiscovered ||= hasAdmittedTransientDiscovery(safeReadCalls, turnReceipts);
        if (musicalTracker !== null) {
            for (const [index, admitted] of turnReceipts.entries()) {
                const raw = rawTurnReceipts[index];
                const call = safeReadCalls[index]?.call;
                if (raw !== undefined && call !== undefined) {
                    musicalTracker.admit(call, raw, admitted);
                }
            }
        }
        retainExecutedCompilations(executedReads, turnReceipts, retainedCompilations);
    }

    return {
        status: 'rejected',
        reason: 'Provider exhausted the bounded application tool-loop turns.',
        receipts,
        turns: limits.maxTurns,
    };
}
