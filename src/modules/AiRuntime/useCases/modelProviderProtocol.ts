import {
    type ModelProviderCapabilities,
    type ModelProviderName,
    type ModelProviderProtocol,
} from '../models/ModelProviderProtocol';

import { compileProviderRequest } from './providerProtocol/compileProviderRequest';
import { startProviderSession } from './providerProtocol/providerSession';

const LOCAL_CAPABILITIES = {
    cacheControls: ['provider-default'],
    dataPolicies: ['local-only', 'remote-allowed'],
    media: { audio: 'unavailable', image: 'unavailable', video: 'unavailable' },
    reasoningControls: ['provider-default'],
    streaming: true,
    text: true,
} as const;

const REMOTE_CAPABILITIES = {
    cacheControls: ['provider-default'],
    dataPolicies: ['remote-allowed'],
    media: { audio: 'unavailable', image: 'unavailable', video: 'unavailable' },
    reasoningControls: ['provider-default'],
    streaming: true,
    text: true,
} as const;

const CAPABILITIES: Record<ModelProviderName, ModelProviderCapabilities> = {
    webllm: {
        ...LOCAL_CAPABILITIES,
        contextWindowTokens: null,
        maxOutputTokens: null,
        parallelToolCalls: false,
        structuredOutput: false,
        tools: true,
    },
    anthropic: {
        ...REMOTE_CAPABILITIES,
        contextWindowTokens: null,
        maxOutputTokens: null,
        parallelToolCalls: false,
        structuredOutput: false,
        tools: true,
    },
    openai: {
        ...REMOTE_CAPABILITIES,
        contextWindowTokens: null,
        maxOutputTokens: null,
        parallelToolCalls: true,
        structuredOutput: false,
        tools: true,
    },
    'openai-compatible': {
        ...REMOTE_CAPABILITIES,
        contextWindowTokens: null,
        maxOutputTokens: null,
        parallelToolCalls: false,
        structuredOutput: false,
        tools: true,
    },
};

type CreateModelProviderProtocolInput = {
    provider: ModelProviderName;
    model?: string | null;
};

export function createModelProviderProtocol(input: CreateModelProviderProtocolInput): ModelProviderProtocol {
    const capabilities = structuredClone(CAPABILITIES[input.provider]);
    return {
        capabilities,
        compileRequest: (request) => compileProviderRequest(input.provider, capabilities, request),
        start: (request) =>
            startProviderSession({
                provider: input.provider,
                model: input.model ?? null,
                capabilities,
                request,
            }),
    };
}
