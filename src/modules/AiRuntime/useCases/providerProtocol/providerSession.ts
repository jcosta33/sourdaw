import {
    AGENT_DATA_CATEGORIES,
    classifyAgentDataPolicy,
    type AgentDataCategory,
} from '../../models/AgentDataPolicy';
import {
    MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
    type AdmittedModelProviderToolCall,
    type ModelProviderCapabilities,
    type ModelProviderEvent,
    type ModelProviderEventEnvelope,
    type ModelProviderFailure,
    type ModelProviderFinish,
    type ModelProviderFinishEnvelope,
    type ModelProviderName,
    type ModelProviderPartialOutputDisposition,
    type ModelProviderRequest,
    type ModelProviderResult,
    type ModelProviderSession,
    type ModelProviderUsage,
    type ModelProviderUsageCounterName,
} from '../../models/ModelProviderProtocol';
import { type ToolArgumentSchemaViolation } from '../../models/ToolCallResult';
import { readAgentResourceLimits } from '../../stores/agentResourceLimitsStore';
import {
    findJsonSchemaViolation,
    matchesJsonSchema,
    type JsonSchemaViolation,
} from '../../validators/matchesJsonSchema';
import { remoteTransmissionDisclosure } from '../discloseRemoteTransmission';

import { assertProviderStreamShape } from './validateProviderStream';

const MAX_MODEL_PROVIDER_EVENT_BYTES = 64 * 1_024;
const MAX_MODEL_PROVIDER_STREAM_BYTES = 1_024 * 1_024;
const MAX_MODEL_PROVIDER_EVENTS = 4_096;
const MAX_IGNORED_PROVIDER_EVENTS = 64;
const MAX_PROVIDER_ID_LENGTH = 256;
const MAX_VIOLATION_PATH_SEGMENTS = 10;
const VIOLATION_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]{1,48}$/u;

type AdmittedProviderEvent =
    | Exclude<ModelProviderEvent, { type: 'tool-call' }>
    | { type: 'tool-call'; call: AdmittedModelProviderToolCall };

type ProviderSessionState = {
    provider: ModelProviderName;
    model: string | null;
    request: ModelProviderRequest;
    text: string;
    reasoning: string;
    structuredOutput: unknown;
    toolCalls: AdmittedModelProviderToolCall[];
    ignoredProviderEvents: string[];
    toolCallIds: Set<string>;
    maxProviderToolCalls: number;
    nextSequence: number;
    streamBytes: number;
    eventCount: number;
    finished: boolean;
    usage: ModelProviderUsage;
    unavailableUsageCounters: Set<ModelProviderUsageCounterName>;
};

function hasAdmissibleRemoteDataCategories(categories: unknown): categories is AgentDataCategory[] {
    return (
        Array.isArray(categories) &&
        categories.length > 0 &&
        categories.every((category) => AGENT_DATA_CATEGORIES.some((known) => known === category)) &&
        new Set(categories).size === categories.length
    );
}

function isValidIdentityPart(value: string): boolean {
    return value.trim().length > 0 && value.length <= MAX_PROVIDER_ID_LENGTH;
}

function encodedJsonBytes(value: unknown): number {
    let serialized: string | undefined;
    try {
        serialized = JSON.stringify(value);
    } catch {
        throw new TypeError('Provider stream payload is not valid bounded JSON.');
    }
    if (serialized === undefined) {
        throw new TypeError('Provider stream payload is not valid bounded JSON.');
    }
    return new TextEncoder().encode(serialized).byteLength;
}

function hasOutput(result: Pick<ModelProviderResult, 'output'>): boolean {
    return (
        result.output.text.length > 0 ||
        result.output.reasoning.length > 0 ||
        result.output.toolCalls.length > 0 ||
        result.output.structuredOutput !== null
    );
}

function boundedViolation(violation: JsonSchemaViolation): ToolArgumentSchemaViolation {
    const segments = violation.path.slice(0, MAX_VIOLATION_PATH_SEGMENTS).map((segment) => {
        const text = String(segment);
        return VIOLATION_PATH_SEGMENT_PATTERN.test(text) ? text : '*';
    });
    if (violation.path.length > MAX_VIOLATION_PATH_SEGMENTS) {
        segments.push('*');
    }
    return { kind: violation.kind, path: segments.map((segment) => `/${segment}`).join('') };
}

function createSessionState(input: {
    provider: ModelProviderName;
    model: string | null;
    request: ModelProviderRequest;
}): ProviderSessionState {
    return {
        provider: input.provider,
        model: input.model,
        request: input.request,
        text: '',
        reasoning: '',
        structuredOutput: null,
        toolCalls: [],
        ignoredProviderEvents: [],
        toolCallIds: new Set<string>(),
        maxProviderToolCalls: readAgentResourceLimits().maxProviderToolCalls,
        nextSequence: 0,
        streamBytes: 0,
        eventCount: 0,
        finished: false,
        usage: {
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            reasoningTokens: null,
            provenance: 'unavailable',
        },
        unavailableUsageCounters: new Set<ModelProviderUsageCounterName>(),
    };
}

function assertIdentity(
    state: ProviderSessionState,
    envelope: ModelProviderEventEnvelope | ModelProviderFinishEnvelope
): void {
    if (envelope.schemaVersion !== MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION) {
        throw new TypeError('Provider stream schema version does not match the admitted request.');
    }
    if (envelope.runId !== state.request.runId) {
        throw new TypeError('Provider stream run identity does not match the admitted request.');
    }
    if (envelope.requestId !== state.request.requestId) {
        throw new TypeError('Provider stream request identity does not match the admitted request.');
    }
    if (envelope.correlationId !== state.request.correlationId) {
        throw new TypeError('Provider stream correlation identity does not match the admitted request.');
    }
    if (envelope.cancellationGeneration !== state.request.cancellationGeneration) {
        throw new TypeError('Provider stream cancellation generation does not match the admitted request.');
    }
    if (!Number.isSafeInteger(envelope.sequence) || envelope.sequence !== state.nextSequence) {
        throw new TypeError('Provider stream sequence is not the next admitted event.');
    }
}

function assertActive(state: ProviderSessionState): void {
    if (state.finished) {
        throw new TypeError('Provider stream already emitted its terminal outcome.');
    }
}

/**
 * Bounds and identifies a call before anything else, whatever its arguments. Only the schema check
 * depends on the pusher's disposition: a mismatch fails the attempt unless the call was stated
 * `admit-as-violation`, and then it is kept with admission's own reading of where it fails.
 */
function admitToolCall(
    state: ProviderSessionState,
    event: Extract<ModelProviderEvent, { type: 'tool-call' }>
): AdmittedModelProviderToolCall {
    const advertisedTool = state.request.tools?.find((tool) => tool.name === event.call.name);
    if (advertisedTool === undefined) {
        throw new TypeError('Provider stream requested a tool that was not advertised.');
    }
    if (
        !isValidIdentityPart(event.call.id) ||
        !isValidIdentityPart(event.call.name) ||
        state.toolCallIds.has(event.call.id) ||
        state.toolCalls.length >= state.maxProviderToolCalls
    ) {
        throw new TypeError('Provider stream tool arguments are incomplete or invalid.');
    }
    const call = { id: event.call.id, name: event.call.name, arguments: event.call.arguments };
    const violation = findJsonSchemaViolation(event.call.arguments, advertisedTool.parameters);
    if (violation === null) {
        return call;
    }
    if (event.schemaMismatch !== 'admit-as-violation') {
        throw new TypeError('Provider stream tool arguments are incomplete or invalid.');
    }
    return { ...call, argumentSchemaViolation: boundedViolation(violation) };
}

function admitEvent(state: ProviderSessionState, envelope: ModelProviderEventEnvelope): AdmittedProviderEvent {
    assertActive(state);
    assertIdentity(state, envelope);
    const eventBytes = encodedJsonBytes(envelope.event);
    if (eventBytes > MAX_MODEL_PROVIDER_EVENT_BYTES) {
        throw new TypeError('Provider stream event payload exceeds its size limit.');
    }
    if (
        state.eventCount >= MAX_MODEL_PROVIDER_EVENTS ||
        state.streamBytes + eventBytes > MAX_MODEL_PROVIDER_STREAM_BYTES
    ) {
        throw new TypeError('Provider stream exceeds its bounded event or payload limit.');
    }
    assertProviderStreamShape('event', envelope.event);
    const event = envelope.event;
    if (event.type === 'text') {
        const nextText = event.mode === 'delta' ? `${state.text}${event.text}` : event.text;
        if (new TextEncoder().encode(nextText).byteLength > MAX_MODEL_PROVIDER_STREAM_BYTES) {
            throw new TypeError('Provider stream accumulated text exceeds its size limit.');
        }
    }
    if (event.type === 'reasoning') {
        const nextReasoning = event.mode === 'delta' ? `${state.reasoning}${event.text}` : event.text;
        if (new TextEncoder().encode(nextReasoning).byteLength > MAX_MODEL_PROVIDER_STREAM_BYTES) {
            throw new TypeError('Provider stream accumulated reasoning exceeds its size limit.');
        }
    }
    const admitted: AdmittedProviderEvent =
        event.type === 'tool-call' ? { type: 'tool-call', call: admitToolCall(state, event) } : event;
    if (event.type === 'structured-output') {
        if (
            state.request.operation !== 'structured-output' ||
            state.request.responseSchema === undefined ||
            !matchesJsonSchema(event.value, state.request.responseSchema)
        ) {
            throw new TypeError('Provider stream structured output is invalid.');
        }
    }
    if (
        event.type === 'unknown' &&
        (!isValidIdentityPart(event.providerEventType) ||
            state.ignoredProviderEvents.length >= MAX_IGNORED_PROVIDER_EVENTS)
    ) {
        throw new TypeError('Provider stream unknown-event retention limit was exceeded.');
    }
    state.nextSequence += 1;
    state.eventCount += 1;
    state.streamBytes += eventBytes;
    return admitted;
}

function applyUsage(
    state: ProviderSessionState,
    input: {
        mode: 'delta' | 'cumulative-snapshot' | 'final';
        next: Omit<ModelProviderUsage, 'provenance'>;
        provenance: ModelProviderUsage['provenance'];
        newlyUnavailableCounters?: readonly ModelProviderUsageCounterName[];
    }
): void {
    const newlyUnavailableCounters =
        input.newlyUnavailableCounters === undefined ? [] : input.newlyUnavailableCounters;
    for (const counterName of newlyUnavailableCounters) {
        state.unavailableUsageCounters.add(counterName);
    }
    const foldCounter = (
        counterName: Exclude<ModelProviderUsageCounterName, 'cacheWriteInputTokens'>,
        current: number | null,
        nextValue: number | null
    ): number | null => {
        if (newlyUnavailableCounters.includes(counterName)) {
            return null;
        }
        if (nextValue === null) {
            return current;
        }
        if (input.mode !== 'delta') {
            state.unavailableUsageCounters.delete(counterName);
            return nextValue;
        }
        if (state.unavailableUsageCounters.has(counterName)) {
            return null;
        }
        const total = (current ?? 0) + nextValue;
        if (Number.isSafeInteger(total)) {
            return total;
        }
        state.unavailableUsageCounters.add(counterName);
        return null;
    };
    const foldCacheWriteInputTokens = (): number | null | undefined => {
        const currentWasReported = Object.hasOwn(state.usage, 'cacheWriteInputTokens');
        const nextWasReported = Object.hasOwn(input.next, 'cacheWriteInputTokens');
        const nextValue = input.next.cacheWriteInputTokens;
        if (newlyUnavailableCounters.includes('cacheWriteInputTokens')) {
            return null;
        }
        if (!nextWasReported || nextValue === undefined) {
            return state.usage.cacheWriteInputTokens;
        }
        if (nextValue === null) {
            return currentWasReported ? state.usage.cacheWriteInputTokens : null;
        }
        if (input.mode === 'delta') {
            if (state.unavailableUsageCounters.has('cacheWriteInputTokens')) {
                return null;
            }
            const total = (state.usage.cacheWriteInputTokens ?? 0) + nextValue;
            if (Number.isSafeInteger(total)) {
                return total;
            }
            state.unavailableUsageCounters.add('cacheWriteInputTokens');
            return null;
        }
        state.unavailableUsageCounters.delete('cacheWriteInputTokens');
        return nextValue;
    };
    const cacheWriteInputTokens = foldCacheWriteInputTokens();
    const inputTokens = foldCounter('inputTokens', state.usage.inputTokens, input.next.inputTokens);
    const outputTokens = foldCounter('outputTokens', state.usage.outputTokens, input.next.outputTokens);
    const cachedInputTokens = foldCounter('cachedInputTokens', state.usage.cachedInputTokens, input.next.cachedInputTokens);
    const reasoningTokens = foldCounter('reasoningTokens', state.usage.reasoningTokens, input.next.reasoningTokens);
    if (cacheWriteInputTokens === undefined) {
        state.usage = {
            inputTokens,
            outputTokens,
            cachedInputTokens,
            reasoningTokens,
            provenance: input.provenance,
        };
    } else {
        state.usage = {
            inputTokens,
            outputTokens,
            cachedInputTokens,
            cacheWriteInputTokens,
            reasoningTokens,
            provenance: input.provenance,
        };
    }
}

function createFailure(
    state: ProviderSessionState,
    failure: Pick<ModelProviderFailure, 'code' | 'retryable' | 'safeMessage'>,
    disposition: ModelProviderPartialOutputDisposition
): ModelProviderFailure {
    return {
        ...failure,
        correlationId: state.request.correlationId,
        partialOutputDisposition: disposition,
    };
}

function resultForFinish(state: ProviderSessionState, finish: ModelProviderFinish): ModelProviderResult {
    const base: ModelProviderResult = {
        schemaVersion: MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
        provider: state.provider,
        model: state.model,
        correlationId: state.request.correlationId,
        status: 'complete',
        output: {
            text: state.text,
            reasoning: state.reasoning,
            toolCalls: structuredClone(state.toolCalls),
            structuredOutput: structuredClone(state.structuredOutput),
        },
        usage: { ...state.usage },
        finishReason: finish.reason,
        partialOutputDisposition: 'none',
        failure: null,
        ignoredProviderEvents: [...state.ignoredProviderEvents],
    };
    const outputExists = hasOutput(base);
    const inputTokens = state.usage.inputTokens ?? 0;
    const outputTokens = state.usage.outputTokens ?? 0;
    const exceedsBudget =
        inputTokens > state.request.budget.maxInputTokens ||
        outputTokens > state.request.budget.maxOutputTokens ||
        inputTokens + outputTokens > state.request.budget.maxTotalTokens;
    if (exceedsBudget) {
        const disposition = outputExists ? 'preserve' : 'discard';
        return {
            ...base,
            status: outputExists ? 'partial' : 'failed',
            partialOutputDisposition: disposition,
            failure: createFailure(
                state,
                {
                    code: 'budget-exhausted',
                    retryable: false,
                    safeMessage: 'The model provider response exceeded the admitted token budget.',
                },
                disposition
            ),
        };
    }
    if (finish.reason === 'stop') {
        return base;
    }
    const disposition = outputExists ? 'preserve' : 'discard';
    if (finish.reason === 'cancelled') {
        return {
            ...base,
            status: 'cancelled',
            partialOutputDisposition: disposition,
            failure: createFailure(
                state,
                { code: 'cancelled', retryable: true, safeMessage: 'The model provider request was cancelled.' },
                disposition
            ),
        };
    }
    if (finish.reason === 'length') {
        return {
            ...base,
            status: outputExists ? 'partial' : 'failed',
            partialOutputDisposition: disposition,
            failure: createFailure(
                state,
                {
                    code: 'output-limit',
                    retryable: true,
                    safeMessage: 'The model provider stopped at its output limit.',
                },
                disposition
            ),
        };
    }
    return {
        ...base,
        status: outputExists ? 'partial' : 'failed',
        partialOutputDisposition: disposition,
        failure: createFailure(state, finish.failure, disposition),
    };
}

function pushProviderEvent(state: ProviderSessionState, envelope: ModelProviderEventEnvelope): void {
    const event = admitEvent(state, envelope);
    if (event.type === 'text') {
        state.text = event.mode === 'delta' ? `${state.text}${event.text}` : event.text;
        return;
    }
    if (event.type === 'reasoning') {
        state.reasoning = event.mode === 'delta' ? `${state.reasoning}${event.text}` : event.text;
        return;
    }
    if (event.type === 'tool-call') {
        state.toolCallIds.add(event.call.id);
        state.toolCalls.push(structuredClone(event.call));
        return;
    }
    if (event.type === 'structured-output') {
        state.structuredOutput = structuredClone(event.value);
        return;
    }
    if (event.type === 'usage') {
        applyUsage(state, {
            mode: event.mode,
            next: event.usage,
            provenance: event.provenance,
            newlyUnavailableCounters: event.unavailableCounters,
        });
        return;
    }
    state.ignoredProviderEvents.push(event.providerEventType);
}

function finishProviderSession(
    state: ProviderSessionState,
    envelope: ModelProviderFinishEnvelope
): ModelProviderResult {
    assertActive(state);
    assertIdentity(state, envelope);
    if (encodedJsonBytes(envelope.finish) > MAX_MODEL_PROVIDER_EVENT_BYTES) {
        throw new TypeError('Provider stream terminal payload exceeds its size limit.');
    }
    assertProviderStreamShape('finish', envelope.finish);
    state.finished = true;
    state.nextSequence += 1;
    return resultForFinish(state, envelope.finish);
}

export function startProviderSession(input: {
    provider: ModelProviderName;
    model: string | null;
    capabilities: ModelProviderCapabilities;
    request: ModelProviderRequest;
}): ModelProviderSession {
    if (input.request.dataPolicy === 'remote-allowed' && input.capabilities.dataPolicies.length === 1) {
        const categories = input.request.dataCategories;
        if (
            !hasAdmissibleRemoteDataCategories(categories) ||
            !remoteTransmissionDisclosure.consume({
                evidence: input.request.remoteDisclosure,
                categories,
                correlationId: input.request.correlationId,
                requestId: input.request.requestId,
            }) ||
            classifyAgentDataPolicy({ destination: 'provider', categories }).transmission !== 'allowed'
        ) {
            throw new TypeError('The hosted provider request lacks admitted data disclosure.');
        }
    }
    const state = createSessionState({
        provider: input.provider,
        model: input.model,
        request: input.request,
    });
    return {
        push(envelope) {
            pushProviderEvent(state, envelope);
        },
        finish(envelope) {
            return finishProviderSession(state, envelope);
        },
    };
}
