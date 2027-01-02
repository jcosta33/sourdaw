import { isAiRuntimeConfigurationChangedError } from '../errors/AiRuntimeConfigurationChangedError';
import {
    type AgentDataCategory,
    type AgentDataRetention,
    type RemoteTransmissionDisclosure,
    REMOTE_TEXT_AGENT_DATA_CATEGORIES,
} from '../models/AgentDataPolicy';
import {
    MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
    type ModelProviderMessage,
    type ModelProviderName,
    type ModelProviderRequestInput,
    type ModelProviderResult,
} from '../models/ModelProviderProtocol';
import { MODEL_TEXT_MAX_INPUT_TOKENS } from '../models/ModelTextRequestLimits';
import { streamCloudChatCompletion } from '../repositories/cloudLlm/cloudInference/streamCloudChatCompletion';
import { getCloudProviderInfo } from '../repositories/cloudLlm/getCloudProviderInfo';
import { readAgentResourceLimits } from '../stores/agentResourceLimitsStore';

import { createModelProviderStreamWriter } from './createModelProviderStreamWriter';
import { remoteTransmissionDisclosure } from './discloseRemoteTransmission';
import { getBackendChain } from './llmOrchestration/backendResolution/getBackendChain';
import { createModelProviderProtocol } from './modelProviderProtocol';

type StreamHostedModelTextInput = {
    correlationId: string;
    runId?: string;
    requestId?: string;
    cancellationGeneration?: number;
    messages: ModelProviderMessage[];
    maxOutputTokens: number;
    temperature?: number;
    onToken: (text: string) => void;
    signal?: AbortSignal;
    remoteDisclosure?: RemoteTransmissionDisclosure;
    messageDataCategories?: readonly AgentDataCategory[];
};

const UNKNOWN_RETENTION: AgentDataRetention = {
    applicationState: 'unknown',
    abuseMonitoring: 'unknown',
    promptCache: 'unknown',
    safetyLegalException: 'unknown',
    unknown: 'unknown',
};

const PROVIDER_NOT_CONFIGURED = {
    code: 'hosted-provider-unavailable',
    safeMessage: 'The hosted model provider is not configured.',
} as const;

const PROVIDER_NOT_SELECTED = {
    code: 'hosted-provider-not-selected',
    safeMessage: 'The hosted model provider is not selected, so nothing was sent to it.',
} as const;

function unavailableResult(
    input: StreamHostedModelTextInput,
    reason: { code: string; safeMessage: string } = PROVIDER_NOT_CONFIGURED
): ModelProviderResult {
    return {
        schemaVersion: MODEL_PROVIDER_PROTOCOL_SCHEMA_VERSION,
        provider: 'openai-compatible',
        model: null,
        correlationId: input.correlationId,
        status: 'unavailable',
        output: { text: '', reasoning: '', toolCalls: [], structuredOutput: null },
        usage: {
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            reasoningTokens: null,
            provenance: 'unavailable',
        },
        finishReason: 'unavailable',
        partialOutputDisposition: 'none',
        failure: {
            code: reason.code,
            correlationId: input.correlationId,
            retryable: true,
            safeMessage: reason.safeMessage,
            partialOutputDisposition: 'none',
        },
        ignoredProviderEvents: [],
    };
}

function resolveHostedDataCategories(extra?: readonly AgentDataCategory[]): AgentDataCategory[] {
    if (extra === undefined || extra.length === 0) {
        return [...REMOTE_TEXT_AGENT_DATA_CATEGORIES];
    }
    return Array.from(new Set<AgentDataCategory>([...REMOTE_TEXT_AGENT_DATA_CATEGORIES, ...extra]));
}

function buildDisclosureInput(
    input: StreamHostedModelTextInput,
    categories: readonly AgentDataCategory[],
    requestId: string,
    provider: ModelProviderName
) {
    const disclosureInput: Parameters<typeof remoteTransmissionDisclosure.issue>[0] = {
        categories,
        correlationId: input.correlationId,
        requestId,
        provider,
    };
    if (input.runId !== undefined) {
        disclosureInput.runId = input.runId;
    }
    return disclosureInput;
}

function buildCompileRequestInput(
    input: StreamHostedModelTextInput,
    dataCategories: readonly AgentDataCategory[],
    requestId: string,
    provider: ModelProviderName
): ModelProviderRequestInput {
    const maxOutputTokens = Math.min(input.maxOutputTokens, readAgentResourceLimits().maxModelOutputTokens);
    const request: ModelProviderRequestInput = {
        correlationId: input.correlationId,
        operation: 'text',
        modality: 'text',
        messages: input.messages,
        stream: true,
        limits: { maxOutputTokens },
        controls: { cache: 'provider-default', reasoning: 'provider-default' },
        budget: {
            maxInputTokens: MODEL_TEXT_MAX_INPUT_TOKENS,
            maxOutputTokens,
            maxTotalTokens: MODEL_TEXT_MAX_INPUT_TOKENS + maxOutputTokens,
        },
        dataPolicy: 'remote-allowed',
        dataCategories: [...dataCategories],
        remoteDisclosure: remoteTransmissionDisclosure.issue(
            buildDisclosureInput(input, dataCategories, requestId, provider)
        ),
    };
    if (input.runId !== undefined) {
        request.runId = input.runId;
    }
    if (input.requestId !== undefined) {
        request.requestId = input.requestId;
    }
    if (input.cancellationGeneration !== undefined) {
        request.cancellationGeneration = input.cancellationGeneration;
    }
    return request;
}

export async function streamHostedModelText(input: StreamHostedModelTextInput): Promise<ModelProviderResult> {
    // Project data leaves the device only on the user's explicit hosted selection, never under
    // Automatic; the backend chain is the one place that rule lives.
    if (!getBackendChain().includes('cloud')) {
        return unavailableResult(input, PROVIDER_NOT_SELECTED);
    }
    const providerInfo = getCloudProviderInfo();
    if (providerInfo === null) {
        return unavailableResult(input);
    }

    const protocol = createModelProviderProtocol({
        provider: providerInfo.provider,
        model: providerInfo.model,
    });
    const requestId = input.requestId ?? input.correlationId;
    const dataCategories = resolveHostedDataCategories(input.messageDataCategories);
    const remoteDisclosure = {
        requestId,
        categories: dataCategories,
        retention: UNKNOWN_RETENTION,
    };
    const finishWithDisclosure = (result: ModelProviderResult): ModelProviderResult => ({
        ...result,
        remoteDisclosure,
    });
    const compiled = protocol.compileRequest(
        buildCompileRequestInput(input, dataCategories, requestId, providerInfo.provider)
    );
    if (compiled.status === 'unavailable') {
        return finishWithDisclosure({
            ...unavailableResult(input),
            provider: providerInfo.provider,
            model: providerInfo.model,
            failure: compiled.failure,
        });
    }

    const session = protocol.start(compiled.request);
    const writer = createModelProviderStreamWriter(compiled.request, session);
    try {
        const outcome = await streamCloudChatCompletion(
            compiled.request.messages,
            (text) => {
                writer.push({ type: 'text', mode: 'delta', text });
                input.onToken(text);
            },
            {
                maxTokens: compiled.request.limits.maxOutputTokens,
                temperature: input.temperature,
                signal: input.signal,
                onUsage: (event) => writer.push(event),
                onUnknownEvent: (providerEventType) => writer.push({ type: 'unknown', providerEventType }),
                onReasoning: (text) => writer.push({ type: 'reasoning', mode: 'delta', text }),
            }
        );
        if (outcome.status === 'complete') {
            return finishWithDisclosure(writer.finish({ reason: 'stop' }));
        }
        if (outcome.finishReason === 'length') {
            return finishWithDisclosure(writer.finish({ reason: 'length' }));
        }
        if (outcome.finishReason === 'refusal') {
            return finishWithDisclosure(
                writer.finish({
                    reason: 'refusal',
                    failure: {
                        code: 'hosted-provider-refusal',
                        retryable: false,
                        safeMessage: outcome.safeMessage,
                    },
                })
            );
        }
        return finishWithDisclosure(
            writer.finish({
                reason: 'error',
                failure: {
                    code: 'hosted-provider-incomplete',
                    retryable: true,
                    safeMessage: outcome.safeMessage,
                },
            })
        );
    } catch (error) {
        if (
            input.signal?.aborted ||
            isAiRuntimeConfigurationChangedError(error) ||
            (error instanceof Error && error.name === 'AbortError')
        ) {
            return finishWithDisclosure(writer.finish({ reason: 'cancelled' }));
        }
        return finishWithDisclosure(
            writer.finish({
                reason: 'error',
                failure: {
                    code: 'hosted-provider-failed',
                    retryable: true,
                    safeMessage: 'The hosted model provider request failed.',
                },
            })
        );
    }
}
