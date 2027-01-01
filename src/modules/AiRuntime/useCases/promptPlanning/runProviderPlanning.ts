import { AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS } from '../../models/AgentContext';
import { REMOTE_EVIDENCE_AGENT_DATA_CATEGORIES } from '../../models/AgentDataPolicy';
import { MAX_LLM_ACTIONS_PER_BATCH } from '../../models/LlmActionLimits';
import { READONLY_ANSWER_MAX_OUTPUT_TOKENS } from '../../models/PlanningProfile';
import { type ToolSchema } from '../../models/ToolDefinitions';
import { type LocalWorkflowGrounding } from '../../models/WorkflowCapability';
import { matchesJsonSchema } from '../../validators/matchesJsonSchema';
import { BRIEF_COMPILE_TOOL_NAME, RECIPE_EXPANSION_TOOL_NAME, TRANSFORM_COMPILE_TOOL_NAME } from '../agentToolCatalog';
import { type ApplicationOwnedToolLoopOutcome, runApplicationOwnedToolLoop } from '../applicationOwnedToolLoop';
import { executeBriefCompile } from '../executeBriefCompile';
import { executeRecipeExpansion } from '../executeRecipeExpansion';
import { executeTransformCompile } from '../executeTransformCompile';
import { generateToolPlanningOutcome } from '../llmOrchestration/inference';
import { projectPlanningProviderToolSchemas } from '../projectPlanningProviderToolSchemas';

import { type PromptPlanningRun } from './promptPlanningTypes';

import type { HostedTurnRequest } from '../llmOrchestration/planning/toolPlanningTypes';

type ToolLoopInput = Parameters<typeof runApplicationOwnedToolLoop>[0];
type RequestTurnInput = Parameters<ToolLoopInput['requestTurn']>[0];
type PlanningTurnOutcome = Awaited<ReturnType<typeof generateToolPlanningOutcome>>;

function createHostedTurn(run: PromptPlanningRun, request: RequestTurnInput): HostedTurnRequest {
    const { readonly, initialPlanningContext } = run.prepared;
    const hostedTurn: HostedTurnRequest = {
        firstUserMessage: initialPlanningContext.message,
        history: request.history,
        budgetNote: request.budgetNote,
        transientOnsetsDiscovered: request.transientOnsetsDiscovered,
        localReceiptContextComplete:
            request.receiptContext === null ||
            request.receiptContext.length <= AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
    };
    if (readonly) {
        hostedTurn.maxOutputTokens = READONLY_ANSWER_MAX_OUTPUT_TOKENS;
        hostedTurn.readonlyAnswer = true;
    } else {
        hostedTurn.answersSchemaInvalidCalls = true;
    }
    if (initialPlanningContext.hostedThreadCarriesMeasurement) {
        hostedTurn.messageDataCategories = REMOTE_EVIDENCE_AGENT_DATA_CATEGORIES;
    }
    return hostedTurn;
}

function createLocalWorkflowGrounding(
    planningContext: ReturnType<PromptPlanningRun['prepared']['buildPlanningContext']>
): LocalWorkflowGrounding {
    return {
        keptCapabilityIds: planningContext.localWorkflowCapabilityIds,
    };
}

function readTurnRejection(input: {
    run: PromptPlanningRun;
    turn: PlanningTurnOutcome;
    phaseSchemas: readonly ToolSchema[];
}): Extract<PlanningTurnOutcome, { status: 'rejected' }> | null {
    const { run, turn, phaseSchemas } = input;
    if (turn.status !== 'complete' || !run.prepared.readonly) {
        return null;
    }
    if (
        turn.toolCalls.length === 0 ||
        turn.proposal !== null ||
        turn.toolCalls.some((call) => {
            const schema = phaseSchemas.find((tool) => tool.function.name === call.name);
            return schema === undefined || !matchesJsonSchema(call.arguments, schema.function.parameters);
        })
    ) {
        return {
            status: 'rejected',
            reason: 'Explain refused a tool turn outside its read-only profile.',
        };
    }
    return null;
}

function readRequestPlanningContext(
    run: PromptPlanningRun,
    request: RequestTurnInput
): ReturnType<PromptPlanningRun['prepared']['buildPlanningContext']> {
    if (request.receiptContext === null) {
        return run.prepared.initialPlanningContext;
    }
    return run.prepared.buildPlanningContext(request.receiptContext);
}

function createRequestTurn(run: PromptPlanningRun): ToolLoopInput['requestTurn'] {
    return async (request) => {
        const planningContext = readRequestPlanningContext(run, request);
        const phaseSchemas = projectPlanningProviderToolSchemas(run.prepared.providerToolSchemas, run.input.profile);
        if (!planningContext.authorityComplete) {
            throw new Error('Provider planning cannot continue with incomplete relevant authority.');
        }
        const systemPrompt = run.prepared.getPlanningSystemPrompt();
        const hostedTurn = createHostedTurn(run, request);
        const localWorkflowGrounding = createLocalWorkflowGrounding(planningContext);
        const { signal, prompt, onProviderResult, streamIdentity, onProviderAttempt } = run.input;
        const turn = await generateToolPlanningOutcome(
            systemPrompt,
            planningContext.message,
            phaseSchemas,
            signal,
            prompt,
            onProviderResult,
            streamIdentity,
            onProviderAttempt,
            request.directive,
            hostedTurn,
            planningContext.localMessage,
            localWorkflowGrounding
        );
        return readTurnRejection({ run, turn, phaseSchemas }) ?? turn;
    };
}

function createTransformLoopOptions(
    run: PromptPlanningRun
): Partial<Pick<ToolLoopInput, 'transform' | 'recipe' | 'brief'>> {
    const { transformSnapshot, offersBrief } = run.prepared;
    if (transformSnapshot === null) {
        return {};
    }
    const { prompt, context, streamIdentity } = run.input;
    return {
        transform: {
            toolName: TRANSFORM_COMPILE_TOOL_NAME,
            revision: transformSnapshot.revision,
            execute: (call, { callId, turn }) =>
                executeTransformCompile({ call, callId, turn, snapshot: transformSnapshot }),
        },
        recipe: {
            toolName: RECIPE_EXPANSION_TOOL_NAME,
            revision: transformSnapshot.revision,
            execute: (call, { callId, turn, ordinal }) =>
                executeRecipeExpansion({
                    call,
                    callId,
                    turn,
                    ordinal,
                    context,
                    revision: transformSnapshot.revision,
                }),
        },
        brief: {
            toolName: BRIEF_COMPILE_TOOL_NAME,
            revision: transformSnapshot.revision,
            execute: (call, { callId, turn }) =>
                executeBriefCompile({
                    call,
                    callId,
                    turn,
                    revision: transformSnapshot.revision,
                    prompt,
                    context,
                    sourceRunId: streamIdentity?.runId ?? null,
                    isBriefOffered: offersBrief,
                }),
        },
    };
}

function createToolLoopOptions(run: PromptPlanningRun): ToolLoopInput {
    const { input, prepared } = run;
    return {
        projectContext: input.context,
        musicalContentBinding: input.musicalContentBinding,
        transientOnsetRead: prepared.transientRead,
        textReceiptCharacterBudget: AGENT_CONTEXT_RECEIPT_EVIDENCE_MAX_CHARACTERS,
        loopId: `planning-${crypto.randomUUID()}`,
        limits: {
            maxCallsPerTurn: MAX_LLM_ACTIONS_PER_BATCH + 2,
            maxTotalCalls: MAX_LLM_ACTIONS_PER_BATCH + 16,
        },
        terminalToolNames: prepared.terminalToolNames,
        signal: input.signal,
        measurement: prepared.createMeasurement(),
        requestTurn: createRequestTurn(run),
        ...createTransformLoopOptions(run),
    };
}

export async function runProviderPlanning(run: PromptPlanningRun): Promise<ApplicationOwnedToolLoopOutcome> {
    return runApplicationOwnedToolLoop(createToolLoopOptions(run)).finally(() => run.prepared.transientRead?.dispose());
}
