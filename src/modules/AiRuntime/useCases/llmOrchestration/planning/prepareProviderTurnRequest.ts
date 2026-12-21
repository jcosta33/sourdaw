import { selectExecutableAppActionToolSchemasForPrompt } from '#/modules/Command/useCases';

import { createAiRuntimeError } from '../../../errors/AiRuntimeError';
import { ProviderAttemptAdmissionError } from '../../../errors/ProviderAttemptAdmissionError';
import { type RemoteTransmissionDisclosure } from '../../../models/AgentDataPolicy';
import { MANDATORY_PLANNING_TOOL_NAMES } from '../../../models/AgentToolCatalogNames';
import { ANSWER_INTERPRETATION_TOOL_NAME } from '../../../models/AnswerInterpretation';
import { CREATIVE_INTERPRETATION_TOOL_NAME } from '../../../models/CreativeInterpretation';
import { type RunnableAiBackend } from '../../../models/LlmOrchestrationTypes';
import { estimateCompiledProviderRequestTokenCeiling } from '../../../models/ModelProviderBudgetEstimate';
import {
    type ModelProviderMessage,
    type ModelProviderName,
    type ModelProviderProtocol,
    type ModelProviderRequest,
    type ModelProviderRequestInput,
} from '../../../models/ModelProviderProtocol';
import { MODEL_TEXT_MAX_INPUT_TOKENS } from '../../../models/ModelTextRequestLimits';
import { type ToolSchema } from '../../../models/ToolDefinitions';
import { type LocalWorkflowGrounding } from '../../../models/WorkflowCapability';
import { WORKFLOW_ACTION_TOOL_NAMES, WORKFLOW_CAPABILITY_TOOL_NAME } from '../../../models/WorkflowCapability';
import { usesStrictCloudToolSchemas } from '../../../repositories/cloudLlm/usesStrictCloudToolSchemas';
import { readAgentResourceLimits } from '../../../stores/agentResourceLimitsStore';
import { narrowWebLlmWorkflowSelector, readLocalWorkflowOffer } from '../../../transformers/narrowWebLlmWorkflowTools';
import {
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    ANALYSIS_COMPARE_REFERENCE_TOOL_NAME,
    ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME,
    BRIEF_COMPILE_TOOL_NAME,
} from '../../agentToolCatalog';
import { createModelProviderStreamWriter } from '../../createModelProviderStreamWriter';
import { remoteTransmissionDisclosure } from '../../discloseRemoteTransmission';
import { createModelProviderProtocol } from '../../modelProviderProtocol';
import { declareHostedTurnDataCategories } from '../declareHostedTurnDataCategories';
import { getHostedProposalWireToolSchema } from '../getHostedProposalWireToolSchema';

import {
    type HostedTurnRequest,
    type PreparedProviderTurn,
    type ProviderAttemptState,
    type ProviderStreamWriter,
    type ToolPlanningTurn,
} from './toolPlanningTypes';

// The general-planning mandatory set of a workflow-shaped request (the workflow selector, the
// mandatory planning tools, command-index search, catalog discovery, the joint interpretation tool
// every workflow action tool, and the brief compiler when the request offers it) plus exactly one
// optional or discovered tool, selected below. A
// request no workflow with capability data can ground is offered no workflow action tool, and a
// phase that publishes fewer mandatory tools leaves spare capacity, which never admits another
// command.
export const WEBLLM_TOOL_BUDGET = 36;

// The core planning contract and whichever interpretation control this live phase publishes.
const WEBLLM_APPLICATION_TOOL_NAMES: ReadonlySet<string> = new Set([
    ...MANDATORY_PLANNING_TOOL_NAMES,
    AGENT_COMMAND_INDEX_SEARCH_TOOL_NAME,
    AGENT_CATALOG_DISCOVERY_TOOL_NAME,
    CREATIVE_INTERPRETATION_TOOL_NAME,
    ANSWER_INTERPRETATION_TOOL_NAME,
]);

function readWorkflowSelectionTools(
    toolSchemas: readonly ToolSchema[],
    selectableCapabilityIds: ReturnType<typeof readLocalWorkflowOffer>['selectableCapabilityIds']
): ToolSchema[] {
    return toolSchemas.flatMap((tool) => {
        if (tool.function.name !== WORKFLOW_CAPABILITY_TOOL_NAME) {
            return [];
        }
        const narrowed = narrowWebLlmWorkflowSelector(tool, selectableCapabilityIds);
        if (narrowed === null) {
            return [];
        }
        return [narrowed];
    });
}

function readApplicationTools(toolSchemas: readonly ToolSchema[]): ToolSchema[] {
    return toolSchemas.filter(
        (tool) =>
            WEBLLM_APPLICATION_TOOL_NAMES.has(tool.function.name) || tool.function.name === BRIEF_COMPILE_TOOL_NAME
    );
}

function readActionTools(toolSchemas: readonly ToolSchema[]): ToolSchema[] {
    return toolSchemas.filter(
        (tool) =>
            tool.function.name !== WORKFLOW_CAPABILITY_TOOL_NAME &&
            !WEBLLM_APPLICATION_TOOL_NAMES.has(tool.function.name) &&
            tool.function.name !== ANALYSIS_COMPARE_REFERENCE_TOOL_NAME &&
            tool.function.name !== BRIEF_COMPILE_TOOL_NAME &&
            tool.function.name !== ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME
    );
}

function readWorkflowActionTools(
    actionTools: readonly ToolSchema[],
    workflowSelectionToolCount: number,
    offersWorkflowActions: boolean
): ToolSchema[] {
    if (workflowSelectionToolCount > 0 && offersWorkflowActions) {
        return actionTools.filter((tool) => WORKFLOW_ACTION_TOOL_NAMES.has(tool.function.name));
    }
    return [];
}

function readWebLlmProviderTools(input: {
    toolSchemas: readonly ToolSchema[];
    hostedTurn: HostedTurnRequest | undefined;
    toolSelectionPrompt: string;
    localWorkflowGrounding: LocalWorkflowGrounding | undefined;
}): readonly ToolSchema[] {
    const workflowOffer = readLocalWorkflowOffer(input.localWorkflowGrounding);
    const workflowSelectionTools = readWorkflowSelectionTools(input.toolSchemas, workflowOffer.selectableCapabilityIds);
    const applicationTools = readApplicationTools(input.toolSchemas);
    const actionTools = readActionTools(input.toolSchemas);
    const selectedActionTools = selectExecutableAppActionToolSchemasForPrompt({
        toolSchemas: actionTools,
        prompt: input.toolSelectionPrompt,
    });
    const workflowActionTools = readWorkflowActionTools(
        actionTools,
        workflowSelectionTools.length,
        workflowOffer.offersWorkflowActions
    );
    const mandatoryTools = [...workflowSelectionTools, ...applicationTools, ...workflowActionTools];
    const mandatoryToolNames = new Set(mandatoryTools.map((tool) => tool.function.name));
    let discoveredOnsetTool: ToolSchema | undefined;
    if (input.hostedTurn?.transientOnsetsDiscovered === true) {
        discoveredOnsetTool = input.toolSchemas.find(
            (tool) => tool.function.name === ANALYSIS_DETECT_TRANSIENTS_TOOL_NAME
        );
    }
    const promptActionTools: ToolSchema[] = [];
    if (discoveredOnsetTool !== undefined) {
        promptActionTools.push(discoveredOnsetTool);
    }
    promptActionTools.push(...selectedActionTools);
    const filteredPromptActionTools = promptActionTools.filter((tool) => !mandatoryToolNames.has(tool.function.name));
    return [
        ...mandatoryTools,
        ...filteredPromptActionTools.slice(0, Math.min(1, Math.max(0, WEBLLM_TOOL_BUDGET - mandatoryTools.length))),
    ];
}

function compilePlanningProviderRequest(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    providerTools: readonly ToolSchema[];
    correlationId: string;
    declaredDataCategories: ReturnType<typeof declareHostedTurnDataCategories>;
    remoteDisclosure: RemoteTransmissionDisclosure | undefined;
    maxOutputTokens: number;
    replayedTurn: HostedTurnRequest | undefined;
}): ModelProviderRequestInput {
    let messages: ModelProviderMessage[];
    if (input.backend === 'cloud' && input.replayedTurn !== undefined) {
        messages = buildHostedTurnMessages(input.turn.systemPrompt, input.replayedTurn);
    } else {
        let userMessage = input.turn.userMessage;
        if (input.backend === 'webllm') {
            userMessage = input.turn.localUserMessage;
        }
        messages = [
            { role: 'system', content: input.turn.systemPrompt },
            { role: 'user', content: userMessage },
        ];
    }
    const requestBody = {
        operation: 'tools' as const,
        modality: 'text' as const,
        messages,
        tools: input.providerTools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
        })),
        stream: false,
        limits: { maxOutputTokens: input.maxOutputTokens },
        controls: { cache: 'provider-default' as const, reasoning: 'provider-default' as const },
        budget: {
            maxInputTokens: MODEL_TEXT_MAX_INPUT_TOKENS,
            maxOutputTokens: input.maxOutputTokens,
            maxTotalTokens: MODEL_TEXT_MAX_INPUT_TOKENS + input.maxOutputTokens,
        },
        dataPolicy: input.backend === 'cloud' ? ('remote-allowed' as const) : ('local-only' as const),
    };
    let compileInput: ModelProviderRequestInput;
    if (input.turn.streamIdentity === undefined) {
        compileInput = { correlationId: input.correlationId, ...requestBody };
    } else {
        compileInput = { correlationId: input.correlationId, ...input.turn.streamIdentity, ...requestBody };
    }
    if (input.remoteDisclosure !== undefined) {
        compileInput.dataCategories = input.declaredDataCategories;
        compileInput.remoteDisclosure = input.remoteDisclosure;
    }
    return compileInput;
}

function admitProviderRequest(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    providerName: ModelProviderName;
    providerRequest: ModelProviderRequest;
    remoteDisclosure: RemoteTransmissionDisclosure | undefined;
    state: ProviderAttemptState;
}): void {
    const { turn, backend, providerName, providerRequest, state } = input;
    const estimate = estimateCompiledProviderRequestTokenCeiling(providerRequest);
    const admission = turn.onProviderAttempt?.({
        backend,
        provider: providerName,
        correlationId: providerRequest.correlationId,
        request: providerRequest,
        estimatedTotalTokens: estimate.totalTokenCeiling,
        estimate,
    });
    if (admission?.status === 'rejected') {
        throw new ProviderAttemptAdmissionError(admission.reason);
    }
    state.admittedAttempt = {
        provider: providerName,
        model: turn.readBackendModelId(backend),
        request: providerRequest,
        disclosurePublished: false,
    };
    if (input.remoteDisclosure === undefined) {
        return;
    }
    const publishInput: {
        evidence: RemoteTransmissionDisclosure;
        runId?: string;
        provider?: string;
    } = { evidence: input.remoteDisclosure, provider: providerName };
    if (turn.streamIdentity?.runId !== undefined) {
        publishInput.runId = turn.streamIdentity.runId;
    }
    if (!remoteTransmissionDisclosure.publish(publishInput)) {
        throw createAiRuntimeError('Hosted AI privacy disclosure could not be published.');
    }
    state.admittedAttempt.disclosurePublished = true;
}

function startProviderSession(input: {
    providerProtocol: ModelProviderProtocol;
    providerRequest: ModelProviderRequest;
    state: ProviderAttemptState;
}):
    | {
          kind: 'started';
          providerSystemPrompt: string;
          providerUserMessage: string;
          providerSource: ProviderStreamWriter;
      }
    | { kind: 'rejected' } {
    const providerSession = input.providerProtocol.start(input.providerRequest);
    input.state.providerSession = providerSession;
    const providerSource = createModelProviderStreamWriter(input.providerRequest, providerSession);
    input.state.providerSource = providerSource;
    const providerSystemPrompt = input.providerRequest.messages.find((message) => message.role === 'system')?.content;
    const providerUserMessage = input.providerRequest.messages.find((message) => message.role === 'user')?.content;
    if (providerSystemPrompt === undefined || providerUserMessage === undefined) {
        providerSource.finish({
            reason: 'error',
            failure: {
                code: 'invalid-provider-request',
                retryable: false,
                safeMessage: 'The model provider request is missing required messages.',
            },
        });
        input.state.providerSessionSettled = true;
        return { kind: 'rejected' };
    }
    return { kind: 'started', providerSystemPrompt, providerUserMessage, providerSource };
}

/**
 * The protocol record of a replayed hosted turn: the first user message, then every earlier
 * turn as one assistant message and one tool message per receipt, closed by the remaining-budget
 * note. A turn with no verbatim items to hand back is stated by its calls, exactly as the
 * adapters restate it. The adapters send each dialect's own wire form; this states the same
 * exchange in the provider-neutral shape the record is read in.
 */
function buildHostedTurnMessages(systemPrompt: string, hostedTurn: HostedTurnRequest): ModelProviderMessage[] {
    const messages: ModelProviderMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: hostedTurn.firstUserMessage },
    ];
    for (const record of hostedTurn.history) {
        messages.push({ role: 'assistant', content: JSON.stringify(record.assistantItems ?? record.calls) });
        for (const receipt of record.receipts) {
            messages.push({ role: 'tool', content: JSON.stringify(receipt) });
        }
    }
    if (hostedTurn.history.length > 0) {
        messages.push({ role: 'user', content: hostedTurn.budgetNote });
    }
    return messages;
}

function readProviderRequestId(turn: ToolPlanningTurn, correlationId: string): string {
    return turn.streamIdentity?.requestId ?? correlationId;
}

function readPlanningMaxOutputTokens(turn: ToolPlanningTurn, configuredMaxOutputTokens: number): number {
    return Math.min(configuredMaxOutputTokens, turn.hostedTurn?.maxOutputTokens ?? configuredMaxOutputTokens);
}

export function prepareProviderTurnRequest(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    state: ProviderAttemptState;
}): { kind: 'prepared'; prepared: PreparedProviderTurn } | { kind: 'rejected'; reason: string } {
    const { turn, backend, state } = input;
    const strictHostedProposalWire = backend === 'cloud' && usesStrictCloudToolSchemas();
    let providerTools: readonly ToolSchema[] = turn.toolSchemas;
    if (strictHostedProposalWire) {
        providerTools = turn.toolSchemas.map(getHostedProposalWireToolSchema);
    }
    if (backend === 'webllm') {
        providerTools = readWebLlmProviderTools({
            toolSchemas: turn.toolSchemas,
            hostedTurn: turn.hostedTurn,
            toolSelectionPrompt: turn.toolSelectionPrompt,
            localWorkflowGrounding: turn.localWorkflowGrounding,
        });
        turn.logger.info(
            `[AI Engine] (webllm) Using ${String(providerTools.length)}/${String(turn.toolSchemas.length)} tools`
        );
    }
    const providerName = turn.readProviderName(backend);
    const providerProtocol = createModelProviderProtocol({
        provider: providerName,
        model: turn.readBackendModelId(backend),
    });
    const correlationId = `tool-planning-${crypto.randomUUID()}`;
    const requestId = readProviderRequestId(turn, correlationId);
    const declaredDataCategories = declareHostedTurnDataCategories(
        turn.hostedTurn?.history,
        turn.hostedTurn?.messageDataCategories
    );
    let remoteDisclosure: RemoteTransmissionDisclosure | undefined;
    if (backend === 'cloud') {
        remoteDisclosure = remoteTransmissionDisclosure.prepare({
            categories: declaredDataCategories,
            correlationId,
            requestId,
        });
    }
    const configuredMaxOutputTokens = readAgentResourceLimits().maxModelOutputTokens;
    const maxOutputTokens = readPlanningMaxOutputTokens(turn, configuredMaxOutputTokens);
    const replayedTurn =
        turn.hostedTurn !== undefined && turn.hostedTurn.history.length > 0 ? turn.hostedTurn : undefined;
    const providerRequestInput = compilePlanningProviderRequest({
        turn,
        backend,
        providerTools,
        correlationId,
        declaredDataCategories,
        remoteDisclosure,
        maxOutputTokens,
        replayedTurn,
    });
    const compiledRequest = providerProtocol.compileRequest(providerRequestInput);
    if (compiledRequest.status !== 'ready') {
        return { kind: 'rejected', reason: compiledRequest.failure.safeMessage };
    }
    const providerRequest = compiledRequest.request;
    admitProviderRequest({ turn, backend, providerName, providerRequest, remoteDisclosure, state });
    const started = startProviderSession({ providerProtocol, providerRequest, state });
    if (started.kind === 'rejected') {
        return { kind: 'rejected', reason: 'The model provider request is missing required messages.' };
    }
    return {
        kind: 'prepared',
        prepared: {
            providerName,
            providerRequest,
            providerTools,
            strictHostedProposalWire,
            replayedTurn,
            providerSystemPrompt: started.providerSystemPrompt,
            providerUserMessage: started.providerUserMessage,
            providerSource: started.providerSource,
        },
    };
}
