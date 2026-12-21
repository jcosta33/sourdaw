import { AGENT_DATA_CATEGORIES, classifyAgentDataPolicy, type AgentDataCategory } from '../../models/AgentDataPolicy';
import {
    MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
    type CompiledModelProviderRequest,
    type ModelProviderCapabilities,
    type ModelProviderFailure,
    type ModelProviderName,
    type ModelProviderRequest,
    type ModelProviderRequestInput,
} from '../../models/ModelProviderProtocol';
import { remoteTransmissionDisclosure } from '../discloseRemoteTransmission';

const MAX_MODEL_PROVIDER_REQUEST_BYTES = 1_024 * 1_024;
const MAX_PROVIDER_ID_LENGTH = 256;

type RequestFailure = Pick<ModelProviderFailure, 'code' | 'safeMessage'>;

function hasAdmissibleRemoteDataCategories(categories: unknown): categories is AgentDataCategory[] {
    return (
        Array.isArray(categories) &&
        categories.length > 0 &&
        categories.every((category) => AGENT_DATA_CATEGORIES.some((known) => known === category)) &&
        new Set(categories).size === categories.length
    );
}

function unavailableFailure(input: { code: string; correlationId: string; safeMessage: string }): ModelProviderFailure {
    return {
        ...input,
        retryable: false,
        partialOutputDisposition: 'none',
    };
}

function stringifyProviderPayload(value: unknown): string | undefined {
    return JSON.stringify(value);
}

function encodedJsonBytes(value: unknown): number {
    let serialized: string | undefined;
    try {
        serialized = stringifyProviderPayload(value);
    } catch {
        throw new TypeError('Provider stream payload is not valid bounded JSON.');
    }
    if (serialized === undefined) {
        throw new TypeError('Provider stream payload is not valid bounded JSON.');
    }
    return new TextEncoder().encode(serialized).byteLength;
}

function isValidIdentityPart(value: string): boolean {
    return value.trim().length > 0 && value.length <= MAX_PROVIDER_ID_LENGTH;
}

function unavailableRequest(
    input: ModelProviderRequestInput,
    code: string,
    safeMessage: string
): CompiledModelProviderRequest {
    return {
        status: 'unavailable',
        failure: unavailableFailure({ code, correlationId: input.correlationId, safeMessage }),
    };
}

function readInputCapabilityFailure(
    provider: ModelProviderName,
    capabilities: ModelProviderCapabilities,
    input: ModelProviderRequestInput
): RequestFailure | null {
    if (input.modality !== 'text' && capabilities.media[input.modality] !== 'available') {
        return {
            code: 'modality-unavailable',
            safeMessage: `The ${provider} provider does not support ${input.modality} input.`,
        };
    }
    if (input.operation === 'text' && !capabilities.text) {
        return { code: 'text-unavailable', safeMessage: `The ${provider} provider does not support text generation.` };
    }
    if (input.operation === 'tools' && !capabilities.tools) {
        return { code: 'tools-unavailable', safeMessage: `The ${provider} provider does not support tool calls.` };
    }
    if (input.operation === 'structured-output' && !capabilities.structuredOutput) {
        return {
            code: 'structured-output-unavailable',
            safeMessage: `The ${provider} provider does not support structured output.`,
        };
    }
    return null;
}

function readTransportCapabilityFailure(
    provider: ModelProviderName,
    capabilities: ModelProviderCapabilities,
    input: ModelProviderRequestInput
): RequestFailure | null {
    if (input.stream && !capabilities.streaming) {
        return { code: 'streaming-unavailable', safeMessage: `The ${provider} provider does not support streaming.` };
    }
    if (input.allowParallelToolCalls === true && !capabilities.parallelToolCalls) {
        return {
            code: 'parallel-tools-unavailable',
            safeMessage: `The ${provider} provider does not support parallel tool calls.`,
        };
    }
    return null;
}

function readOperationFailure(
    provider: ModelProviderName,
    capabilities: ModelProviderCapabilities,
    input: ModelProviderRequestInput
): RequestFailure | null {
    return (
        readInputCapabilityFailure(provider, capabilities, input) ??
        readTransportCapabilityFailure(provider, capabilities, input)
    );
}

function readRemoteDataPolicyFailure(input: ModelProviderRequestInput): RequestFailure | null {
    const categories = input.dataCategories;
    const disclosure = input.remoteDisclosure;
    if (
        !hasAdmissibleRemoteDataCategories(categories) ||
        !remoteTransmissionDisclosure.matches({
            evidence: disclosure,
            categories,
            correlationId: input.correlationId,
            requestId: input.requestId ?? input.correlationId,
        }) ||
        classifyAgentDataPolicy({ destination: 'provider', categories }).transmission !== 'allowed'
    ) {
        return {
            code: 'remote-data-policy-rejected',
            safeMessage: 'The hosted provider request lacks admitted data disclosure.',
        };
    }
    return null;
}

function readControlFailure(
    provider: ModelProviderName,
    capabilities: ModelProviderCapabilities,
    input: ModelProviderRequestInput
): RequestFailure | null {
    if (!capabilities.cacheControls.includes(input.controls.cache)) {
        return {
            code: 'cache-control-unavailable',
            safeMessage: `The ${provider} provider does not support the requested cache control.`,
        };
    }
    if (!capabilities.reasoningControls.includes(input.controls.reasoning)) {
        return {
            code: 'reasoning-control-unavailable',
            safeMessage: `The ${provider} provider does not support the requested reasoning control.`,
        };
    }
    if (!capabilities.dataPolicies.includes(input.dataPolicy)) {
        return {
            code: 'data-policy-unavailable',
            safeMessage: `The ${provider} provider cannot satisfy the requested data policy.`,
        };
    }
    if (input.dataPolicy === 'remote-allowed' && capabilities.dataPolicies.length === 1) {
        return readRemoteDataPolicyFailure(input);
    }
    return null;
}

function readLimitsFailure(
    provider: ModelProviderName,
    capabilities: ModelProviderCapabilities,
    input: ModelProviderRequestInput
): RequestFailure | null {
    if (
        capabilities.contextWindowTokens !== null &&
        input.limits.maxContextTokens !== undefined &&
        input.limits.maxContextTokens > capabilities.contextWindowTokens
    ) {
        return {
            code: 'context-limit-unavailable',
            safeMessage: `The ${provider} provider cannot satisfy the context limit.`,
        };
    }
    if (capabilities.maxOutputTokens !== null && input.limits.maxOutputTokens > capabilities.maxOutputTokens) {
        return {
            code: 'output-limit-unavailable',
            safeMessage: `The ${provider} provider cannot satisfy the output limit.`,
        };
    }
    if (input.operation === 'structured-output' && input.responseSchema === undefined) {
        return {
            code: 'invalid-request',
            safeMessage: 'Structured output requires a response schema.',
        };
    }
    return null;
}

function hasInvalidRequestIdentity(input: ModelProviderRequestInput): boolean {
    return (
        !isValidIdentityPart(input.correlationId) ||
        (input.runId !== undefined && !isValidIdentityPart(input.runId)) ||
        (input.requestId !== undefined && !isValidIdentityPart(input.requestId)) ||
        (input.cancellationGeneration !== undefined &&
            (!Number.isSafeInteger(input.cancellationGeneration) || input.cancellationGeneration < 0))
    );
}

function hasInvalidRequestPayload(input: ModelProviderRequestInput): boolean {
    return (
        input.messages.length === 0 ||
        input.messages.some((message) => message.content.length === 0) ||
        input.limits.maxOutputTokens <= 0 ||
        input.budget.maxInputTokens < 0 ||
        input.budget.maxOutputTokens < 0 ||
        input.budget.maxTotalTokens < 0
    );
}

export function compileProviderRequest(
    provider: ModelProviderName,
    capabilities: ModelProviderCapabilities,
    input: ModelProviderRequestInput
): CompiledModelProviderRequest {
    const operationFailure = readOperationFailure(provider, capabilities, input);
    if (operationFailure !== null) {
        return unavailableRequest(input, operationFailure.code, operationFailure.safeMessage);
    }
    const controlFailure = readControlFailure(provider, capabilities, input);
    if (controlFailure !== null) {
        return unavailableRequest(input, controlFailure.code, controlFailure.safeMessage);
    }
    const limitsFailure = readLimitsFailure(provider, capabilities, input);
    if (limitsFailure !== null) {
        return unavailableRequest(input, limitsFailure.code, limitsFailure.safeMessage);
    }
    if (hasInvalidRequestIdentity(input) || hasInvalidRequestPayload(input)) {
        return unavailableRequest(input, 'invalid-request', 'The model provider request is invalid.');
    }
    try {
        if (encodedJsonBytes(input) > MAX_MODEL_PROVIDER_REQUEST_BYTES) {
            return unavailableRequest(input, 'invalid-request', 'The model provider request exceeds its size limit.');
        }
    } catch {
        return unavailableRequest(input, 'invalid-request', 'The model provider request is not valid bounded JSON.');
    }
    const request: ModelProviderRequest = {
        ...structuredClone(input),
        runId: input.runId ?? input.correlationId,
        requestId: input.requestId ?? input.correlationId,
        cancellationGeneration: input.cancellationGeneration ?? 0,
        schemaVersion: MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
    };
    if (input.remoteDisclosure !== undefined) {
        request.remoteDisclosure = input.remoteDisclosure;
    }
    return { status: 'ready', request };
}
