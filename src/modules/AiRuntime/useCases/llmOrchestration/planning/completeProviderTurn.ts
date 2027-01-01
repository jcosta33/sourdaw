import { createAiRuntimeError } from '../../../errors/AiRuntimeError';
import { type AiBackend, type RunnableAiBackend } from '../../../models/LlmOrchestrationTypes';
import {
    type ModelProviderResult,
    type ModelProviderToolCallSchemaMismatch,
} from '../../../models/ModelProviderProtocol';
import { type ToolSchema } from '../../../models/ToolDefinitions';
import { generateCloudToolCalls } from '../../../repositories/cloudLlm/cloudInference/generateCloudToolCalls';
import { type HostedToolPlan } from '../../../repositories/cloudLlm/cloudInference/hostedToolPlan';
import { getCloudProviderInfo } from '../../../repositories/cloudLlm/getCloudProviderInfo';
import { extractAgentPlanProposal, normalizeAgentPlanProposal } from '../../../transformers/normalizeAgentPlanProposal';
import { type ToolCallResult, type ToolPlanningOutcome } from '../../../transformers/toolCallParser';
import { matchesJsonSchema } from '../../../validators/matchesJsonSchema';
import { ANALYSIS_MEASURE_TOOL_NAME, COMMAND_BATCH_PROPOSAL_TOOL_NAME } from '../../agentToolCatalog';
import { decodeHostedProposalWireCall } from '../decodeHostedProposalWireCall';

import { generateLocalToolPlanningOutcome } from './localToolPlanningAttempt';
import { providerReportedUsage } from './providerReportedUsage';
import {
    type GeneratedProviderTurnOutcome,
    type HostedTurnRequest,
    type PreparedProviderTurn,
    type ProviderAttemptState,
    type ProviderStreamWriter,
    type RecordedProviderTurnOutcome,
    type ToolPlanningTurn,
} from './toolPlanningTypes';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function invalidPlanningResult(): ToolPlanningOutcome {
    return { status: 'rejected', reason: 'The model provider returned an invalid planning result.' };
}

function readNormalizedToolCall(call: unknown): ToolCallResult | null {
    if (!isRecord(call)) {
        return null;
    }
    if (
        typeof call.name !== 'string' ||
        typeof call.arguments !== 'object' ||
        call.arguments === null ||
        Array.isArray(call.arguments)
    ) {
        return null;
    }
    if (call.id !== undefined && (typeof call.id !== 'string' || call.id.length === 0)) {
        return null;
    }
    const arguments_ = Object.fromEntries(Object.entries(call.arguments));
    if (typeof call.id === 'string') {
        return { id: call.id, name: call.name, arguments: arguments_ };
    }
    return { name: call.name, arguments: arguments_ };
}

function readCompleteProposal(
    value: Record<string, unknown>,
    toolCalls: ToolCallResult[]
): Extract<ToolPlanningOutcome, { status: 'complete' }>['proposal'] {
    if (value.proposal === undefined) {
        return extractAgentPlanProposal(toolCalls);
    }
    return normalizeAgentPlanProposal(value.proposal);
}

function normalizeGeneratedToolPlanningOutcome(value: unknown): ToolPlanningOutcome {
    if (!isRecord(value)) {
        return invalidPlanningResult();
    }
    if (value.status === 'rejected' && typeof value.reason === 'string') {
        return { status: 'rejected', reason: value.reason };
    }
    if (value.status !== 'complete' || !isUnknownArray(value.toolCalls)) {
        return invalidPlanningResult();
    }
    const toolCalls: ToolCallResult[] = [];
    for (const call of value.toolCalls) {
        const normalized = readNormalizedToolCall(call);
        if (normalized === null) {
            return invalidPlanningResult();
        }
        toolCalls.push(normalized);
    }
    return { status: 'complete', toolCalls, proposal: readCompleteProposal(value, toolCalls) };
}

/**
 * Drops `null`-valued arguments for properties the advertised (unprojected) tool
 * schema leaves optional, before a tool-call event reaches `admitEvent`'s
 * `matchesJsonSchema` check. OpenAI's strict projection forces every optional property into
 * `required` and nullable at every nesting depth, so a
 * conforming strict reply carries an explicit `null` for an argument the caller never meant
 * to set — including inside array-of-object properties like `command.batch.propose`'s
 * `items` — but `admitEvent` validates against the source schema's non-nullable type, which
 * rejects `null`. This walk follows that validator into `properties`, `items`, `oneOf` and
 * `anyOf`. Only an optional property's `null` is dropped; a `null` on a property the
 * enclosing source object requires is left in place so the existing validator still rejects
 * it, and values the schema does not describe are returned unchanged.
 */
function admissibleSchemaValue(value: unknown, schema: unknown): unknown {
    if (!isRecord(schema)) {
        return value;
    }
    const declared = admissibleDeclaredValue(value, schema);
    const oneOfAdmissible = admissibleBranchValue(declared, schema.oneOf);
    return admissibleBranchValue(oneOfAdmissible, schema.anyOf);
}

/**
 * Drops nulls as the first branch of a `oneOf` or `anyOf` that the result then matches reads
 * them. A value that already matches a branch, or that no branch can be satisfied by this
 * way, is returned unchanged so the validator decides.
 */
function admissibleBranchValue(value: unknown, branches: unknown): unknown {
    if (!isUnknownArray(branches) || branches.some((branch) => matchesJsonSchema(value, branch))) {
        return value;
    }
    for (const branch of branches) {
        const candidate = admissibleSchemaValue(value, branch);
        if (matchesJsonSchema(candidate, branch)) {
            return candidate;
        }
    }
    return value;
}

function admissibleDeclaredValue(value: unknown, schema: Record<string, unknown>): unknown {
    if (Array.isArray(value) && schema.items !== undefined) {
        return value.map((item) => admissibleSchemaValue(item, schema.items));
    }
    if (isRecord(value) && isRecord(schema.properties)) {
        const requiredProperties = new Set(Array.isArray(schema.required) ? schema.required : []);
        const admissible: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            const propertyIsDeclared = Object.hasOwn(schema.properties, key);
            if (item === null && propertyIsDeclared && !requiredProperties.has(key)) {
                continue;
            }
            const propertySchema = schema.properties[key];
            admissible[key] = propertyIsDeclared ? admissibleSchemaValue(item, propertySchema) : item;
        }
        return admissible;
    }
    return value;
}

/**
 * Whether a call's schema mismatch is the caller's to answer: only when the caller said it answers
 * one and the provider did not enforce that tool's schema. A WebLLM reply is decoded under a
 * constraint built from the full schemas, which narrows what the model can emit but is not
 * validation (the grammar cannot express every keyword), so the reply is still checked here; a
 * hosted one followed the request's strictness, tool by tool.
 */
function toolCallSchemaMismatch(input: {
    backend: RunnableAiBackend;
    cloudToolPlan: HostedToolPlan | null;
    toolName: string;
    answersSchemaInvalidCalls: boolean;
}): ModelProviderToolCallSchemaMismatch {
    if (!input.answersSchemaInvalidCalls) {
        return 'fail-attempt';
    }
    if (input.backend === 'webllm') {
        return 'admit-as-violation';
    }
    const plan = input.cloudToolPlan;
    const enforced =
        plan !== null && plan.strictToolSchemas && plan.nonStrictToolNames?.includes(input.toolName) !== true;
    return enforced ? 'fail-attempt' : 'admit-as-violation';
}

function admissibleToolCall(input: {
    call: ToolCallResult;
    advertisedTool: ToolSchema | undefined;
    backend: RunnableAiBackend;
    cloudToolPlan: HostedToolPlan | null;
    answersSchemaInvalidCalls: boolean;
}): { arguments: Record<string, unknown>; schemaMismatch: ModelProviderToolCallSchemaMismatch } {
    let admissibleArguments = input.call.arguments;
    if (input.advertisedTool !== undefined) {
        const admissible = admissibleSchemaValue(input.call.arguments, input.advertisedTool.function.parameters);
        if (isRecord(admissible)) {
            admissibleArguments = admissible;
        }
    }
    return {
        arguments: admissibleArguments,
        schemaMismatch: toolCallSchemaMismatch({
            backend: input.backend,
            cloudToolPlan: input.cloudToolPlan,
            toolName: input.call.name,
            answersSchemaInvalidCalls: input.answersSchemaInvalidCalls,
        }),
    };
}

async function generateBackendTurnOutcome(input: {
    turn: ToolPlanningTurn;
    backend: AiBackend;
    state: ProviderAttemptState;
    prepared: PreparedProviderTurn;
}): Promise<GeneratedProviderTurnOutcome> {
    const { turn, backend, state, prepared } = input;
    if (backend === 'cloud') {
        const cloudInference = generateCloudToolCalls(
            prepared.providerSystemPrompt,
            prepared.providerUserMessage,
            prepared.providerTools,
            prepared.providerRequest.limits.maxOutputTokens,
            turn.directive,
            turn.signal,
            prepared.replayedTurn
        );
        const plan = await turn.waitForInference(cloudInference, turn.signal);
        state.cloudToolPlan = plan;
        const toolCalls = plan.calls;
        return {
            kind: 'generated',
            outcome: { status: 'complete', toolCalls, proposal: extractAgentPlanProposal(toolCalls) },
        };
    }
    if (backend === 'webllm') {
        const local = await generateLocalToolPlanningOutcome({
            systemPrompt: prepared.providerSystemPrompt,
            userMessage: prepared.providerUserMessage,
            tools: prepared.providerTools,
            configuredMaxOutputTokens: prepared.providerRequest.limits.maxOutputTokens,
            answeringTurn: turn.answeringTurn,
            signal: turn.signal,
            waitForInference: turn.waitForInference,
            readonlyAnswer: turn.hostedTurn?.readonlyAnswer === true,
        });
        if (local.status === 'refused') {
            const refusedResult = prepared.providerSource.finish({
                reason: 'error',
                failure: {
                    code: local.code,
                    retryable: false,
                    safeMessage: local.reason,
                },
            });
            state.providerSessionSettled = true;
            turn.reportProviderResult(refusedResult);
            turn.logger.warn(`[AI Engine] (webllm) tool planning refused: ${local.reason}`);
            turn.settleRefusedAttempt(backend);
            return {
                kind: 'refused',
                outcome: { status: 'rejected', reason: local.reason, userFacingRefusal: true },
            };
        }
        return { kind: 'generated', outcome: normalizeGeneratedToolPlanningOutcome(local.outcome) };
    }
    throw createAiRuntimeError('No supported AI backend is available.');
}

function recordProviderToolCalls(input: {
    providerSource: ProviderStreamWriter;
    backend: RunnableAiBackend;
    cloudToolPlan: ProviderAttemptState['cloudToolPlan'];
    providerTools: readonly ToolSchema[];
    providerRequest: PreparedProviderTurn['providerRequest'];
    hostedTurn: HostedTurnRequest | undefined;
    toolCalls: ToolCallResult[];
}): void {
    for (const [index, call] of input.toolCalls.entries()) {
        const advertisedTool = input.providerTools.find((tool) => tool.function.name === call.name);
        const admitted = admissibleToolCall({
            call,
            advertisedTool,
            backend: input.backend,
            cloudToolPlan: input.cloudToolPlan,
            answersSchemaInvalidCalls: input.hostedTurn?.answersSchemaInvalidCalls === true,
        });
        input.providerSource.push({
            type: 'tool-call',
            call: {
                id: call.id ?? `${input.providerRequest.correlationId}:${String(index)}`,
                name: call.name,
                arguments: admitted.arguments,
            },
            schemaMismatch: admitted.schemaMismatch,
        });
    }
}

function readNormalizedToolCalls(
    providerToolCalls: ModelProviderResult['output']['toolCalls'],
    providerCallIds: readonly (string | undefined)[]
): ToolCallResult[] {
    return providerToolCalls.map((call, index) => {
        const providerCallId = providerCallIds[index];
        let normalized: ToolCallResult;
        if (providerCallId === undefined) {
            normalized = { name: call.name, arguments: call.arguments };
        } else {
            normalized = { id: providerCallId, name: call.name, arguments: call.arguments };
        }
        if (call.argumentSchemaViolation !== undefined) {
            normalized.argumentSchemaViolation = call.argumentSchemaViolation;
        }
        return normalized;
    });
}

function decodeStrictHostedProposalToolCalls(input: {
    normalizedToolCalls: ToolCallResult[];
    strictHostedProposalWire: boolean;
    toolSchemas: readonly ToolSchema[];
}): ToolCallResult[] | null {
    if (!input.strictHostedProposalWire) {
        return input.normalizedToolCalls;
    }
    for (const [index, call] of input.normalizedToolCalls.entries()) {
        // A call that misses its wire schema keeps the arguments it was refused for.
        if (
            call.argumentSchemaViolation !== undefined ||
            (call.name !== COMMAND_BATCH_PROPOSAL_TOOL_NAME && call.name !== ANALYSIS_MEASURE_TOOL_NAME)
        ) {
            continue;
        }
        const canonicalSchema = input.toolSchemas.find((tool) => tool.function.name === call.name);
        let decoded: ToolCallResult | null = null;
        if (canonicalSchema !== undefined) {
            decoded = decodeHostedProposalWireCall(call, canonicalSchema);
        }
        if (decoded === null) {
            return null;
        }
        input.normalizedToolCalls[index] = decoded;
    }
    return input.normalizedToolCalls;
}

function buildCompletedToolPlanningOutcome(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    state: ProviderAttemptState;
    prepared: PreparedProviderTurn;
    toolCalls: ToolCallResult[];
    providerCallIds: readonly (string | undefined)[];
}): RecordedProviderTurnOutcome {
    const { turn, backend, state, prepared } = input;
    const cloudToolPlan = state.cloudToolPlan;
    if (cloudToolPlan?.usage) {
        providerReportedUsage.record(prepared.providerSource, cloudToolPlan.usage);
    }
    recordProviderToolCalls({
        providerSource: prepared.providerSource,
        backend,
        cloudToolPlan,
        providerTools: prepared.providerTools,
        providerRequest: prepared.providerRequest,
        hostedTurn: turn.hostedTurn,
        toolCalls: input.toolCalls,
    });
    const normalizedResult = prepared.providerSource.finish({ reason: 'stop' });
    state.providerSessionSettled = true;
    let reportedResult: ModelProviderResult = normalizedResult;
    if (cloudToolPlan) {
        reportedResult = {
            ...normalizedResult,
            strictToolSchemas: cloudToolPlan.strictToolSchemas,
            cacheWriteInputTokens: cloudToolPlan.usage?.cacheWriteInputTokens ?? null,
        };
    }
    turn.reportProviderResult(reportedResult);
    turn.logger.info(
        `[AI Engine] (${backend}) ${String(input.toolCalls.length)} tool call(s): ${input.toolCalls.map((call) => call.name).join(', ')}`
    );
    const normalizedToolCalls = readNormalizedToolCalls(normalizedResult.output.toolCalls, input.providerCallIds);
    const decodedToolCalls = decodeStrictHostedProposalToolCalls({
        normalizedToolCalls,
        strictHostedProposalWire: prepared.strictHostedProposalWire,
        toolSchemas: turn.toolSchemas,
    });
    if (decodedToolCalls === null) {
        return { kind: 'rejected', reason: 'Hosted proposal arguments are invalid.' };
    }
    const hostedProvider = backend === 'cloud' ? getCloudProviderInfo()?.provider : undefined;
    // Every hosted turn is reported, so the run's evidence survives in the history
    // whatever the provider named its calls. The items themselves are replayed
    // verbatim only when the provider identified every call of the turn: the
    // receipts answering them correlate by the identifier the loop resolved, and
    // items naming an identifier no receipt can answer are rejected by every
    // hosted dialect. A turn that left a call unidentified reports null items and
    // is restated from its calls under the loop's own identifiers.
    const providerIdentifiedEveryCall = input.providerCallIds.every(
        (callId) => callId !== undefined && callId.length > 0
    );
    const baseOutcome: ToolPlanningOutcome = {
        status: 'complete',
        toolCalls: decodedToolCalls,
        proposal: extractAgentPlanProposal(
            decodedToolCalls.filter((call) => call.argumentSchemaViolation === undefined)
        ),
    };
    if (cloudToolPlan === null || hostedProvider === undefined) {
        return { kind: 'outcome', outcome: baseOutcome };
    }
    return {
        kind: 'outcome',
        outcome: {
            ...baseOutcome,
            providerTurn: {
                provider: hostedProvider,
                assistantItems: providerIdentifiedEveryCall ? cloudToolPlan.assistantItems : null,
            },
        },
    };
}

function recordProviderTurnOutcome(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    state: ProviderAttemptState;
    prepared: PreparedProviderTurn;
    outcome: ToolPlanningOutcome;
}): RecordedProviderTurnOutcome {
    const { turn, backend, state, prepared } = input;
    let outcome = input.outcome;
    if (backend === 'webllm' && outcome.status === 'complete') {
        const advertisedToolNames = new Set(prepared.providerTools.map((tool) => tool.function.name));
        if (outcome.toolCalls.some((call) => !advertisedToolNames.has(call.name))) {
            outcome = {
                status: 'rejected',
                reason: 'Provider requested a tool that was not advertised for this request.',
            };
        }
    }
    if (outcome.status === 'complete') {
        const providerCallIds = outcome.toolCalls.map((call) => call.id);
        return buildCompletedToolPlanningOutcome({
            turn,
            backend,
            state,
            prepared,
            toolCalls: outcome.toolCalls,
            providerCallIds,
        });
    }
    const rejectedResult = prepared.providerSource.finish({
        reason: 'error',
        failure: {
            code: 'tool-planning-rejected',
            retryable: false,
            safeMessage: outcome.reason,
        },
    });
    state.providerSessionSettled = true;
    turn.reportProviderResult(rejectedResult);
    turn.logger.warn(`[AI Engine] (${backend}) tool planning rejected: ${outcome.reason}`);
    return { kind: 'outcome', outcome };
}

export async function completeProviderTurn(input: {
    turn: ToolPlanningTurn;
    backend: RunnableAiBackend;
    state: ProviderAttemptState;
    prepared: PreparedProviderTurn;
}): Promise<ToolPlanningOutcome> {
    const generated = await generateBackendTurnOutcome(input);
    if (generated.kind === 'refused') {
        return generated.outcome;
    }
    const recorded = recordProviderTurnOutcome({
        turn: input.turn,
        backend: input.backend,
        state: input.state,
        prepared: input.prepared,
        outcome: generated.outcome,
    });
    input.turn.settleReady(input.backend);
    if (recorded.kind === 'rejected') {
        return { status: 'rejected', reason: recorded.reason };
    }
    return recorded.outcome;
}
