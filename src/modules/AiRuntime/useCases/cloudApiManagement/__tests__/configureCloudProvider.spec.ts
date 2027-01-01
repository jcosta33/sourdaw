import { beforeEach, describe, expect, it, vi } from 'vitest';

import { answeringStatus } from '../../../stores/answeringStatus';
import { type LlmEngineStatus } from '../../../stores/llmStatusStore';
import { configureCloudProvider } from '../configureCloudProvider';

const mocks = vi.hoisted(() => {
    const llmStatusValue: { value: LlmEngineStatus | null } = { value: { state: 'idle' } };
    return {
        setCloudProviderConfig: vi.fn(async () => undefined),
        llmStatusSet: vi.fn(),
        llmStatusValue,
    };
});

vi.mock('../../../repositories/cloudLlm/setCloudProviderConfig', () => ({
    setCloudProviderConfig: mocks.setCloudProviderConfig,
}));
vi.mock('../../../stores/llmStatusStore', () => ({
    llmStatusStore: {
        get value() {
            return mocks.llmStatusValue.value;
        },
        set: (status: LlmEngineStatus | null) => {
            mocks.llmStatusValue.value = status;
            mocks.llmStatusSet(status);
        },
    },
}));

describe('configureCloudProvider', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        answeringStatus.clear();
        mocks.llmStatusValue.value = { state: 'idle' };
    });

    it('keeps the answering status showing and settles to idle when a turn answers', async () => {
        const generating: LlmEngineStatus = {
            state: 'generating',
            backend: 'cloud',
            provider: 'anthropic',
            modelId: 'old-model',
        };
        mocks.llmStatusValue.value = { state: 'ready', backend: 'cloud', modelId: 'old-model' };
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, generating);

        await configureCloudProvider({
            provider: 'anthropic',
            model: 'claude-test',
            authentication: 'api-key',
            apiKey: 'sk-anthropic-test',
        });

        expect(mocks.llmStatusValue.value).toEqual(generating);

        answeringStatus.settle(turn, { state: 'ready', backend: 'cloud', modelId: 'old-model' });

        expect(mocks.llmStatusValue.value).toEqual({ state: 'idle' });
    });

    it('does not let a turn that started from an idle engine report the replaced provider ready', async () => {
        const turn = answeringStatus.openTurn();
        answeringStatus.publish(turn, {
            state: 'generating',
            backend: 'cloud',
            provider: 'anthropic',
            modelId: 'old-model',
        });

        await configureCloudProvider({
            provider: 'anthropic',
            model: 'claude-test',
            authentication: 'api-key',
            apiKey: 'sk-anthropic-test',
        });
        answeringStatus.settle(turn, { state: 'ready', backend: 'cloud', modelId: 'old-model' });

        expect(mocks.llmStatusValue.value).toEqual({ state: 'idle' });
    });

    it('normalizes models and fixed provider origins without altering the API key', async () => {
        await configureCloudProvider({
            provider: 'openai',
            model: '  gpt-test  ',
            authentication: 'api-key',
            apiKey: '  sk-test-key  ',
        });

        expect(mocks.setCloudProviderConfig).toHaveBeenCalledWith({
            provider: 'openai',
            model: 'gpt-test',
            baseUrl: 'https://api.openai.com/v1',
            authentication: 'api-key',
            apiKey: '  sk-test-key  ',
        });
    });

    it.each(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)(
        'forwards a valid reasoning effort override of %s for the OpenAI provider',
        async (reasoningEffort) => {
            await configureCloudProvider({
                provider: 'openai',
                model: 'gpt-test',
                authentication: 'api-key',
                apiKey: 'sk-test-key',
                reasoningEffort,
            });

            expect(mocks.setCloudProviderConfig).toHaveBeenCalledWith({
                provider: 'openai',
                model: 'gpt-test',
                baseUrl: 'https://api.openai.com/v1',
                authentication: 'api-key',
                apiKey: 'sk-test-key',
                reasoningEffort,
            });
        }
    );

    it('refuses a reasoning effort value outside the supported set', async () => {
        const configurationWithUnsupportedEffort = {
            provider: 'openai',
            model: 'gpt-test',
            authentication: 'api-key',
            apiKey: 'sk-test-key',
            reasoningEffort: 'ultra',
        } as unknown as Parameters<typeof configureCloudProvider>[0];

        await expect(configureCloudProvider(configurationWithUnsupportedEffort)).rejects.toThrow(
            'Reasoning effort is invalid'
        );
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('refuses a reasoning effort override on a non-OpenAI provider', async () => {
        await expect(
            configureCloudProvider({
                provider: 'anthropic',
                model: 'claude-test',
                authentication: 'api-key',
                apiKey: 'sk-anthropic-test',
                reasoningEffort: 'high',
            })
        ).rejects.toThrow('Reasoning effort can only be configured for the OpenAI provider');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('refuses extended thinking on a non-Anthropic provider', async () => {
        await expect(
            configureCloudProvider({
                provider: 'openai',
                model: 'gpt-test',
                authentication: 'api-key',
                apiKey: 'sk-test-key',
                thinking: { type: 'adaptive' },
            })
        ).rejects.toThrow('Extended thinking can only be configured for the Anthropic provider');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('refuses a fixed thinking budget below the documented minimum', async () => {
        await expect(
            configureCloudProvider({
                provider: 'anthropic',
                model: 'claude-test',
                authentication: 'api-key',
                apiKey: 'sk-anthropic-test',
                thinking: { type: 'enabled', budgetTokens: 1023 },
            })
        ).rejects.toThrow('Thinking budget must be an integer of at least 1024 tokens');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('refuses a fractional thinking budget', async () => {
        await expect(
            configureCloudProvider({
                provider: 'anthropic',
                model: 'claude-test',
                authentication: 'api-key',
                apiKey: 'sk-anthropic-test',
                thinking: { type: 'enabled', budgetTokens: 2048.5 },
            })
        ).rejects.toThrow('Thinking budget must be an integer of at least 1024 tokens');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('forwards adaptive extended thinking for the Anthropic provider', async () => {
        await configureCloudProvider({
            provider: 'anthropic',
            model: 'claude-test',
            authentication: 'api-key',
            apiKey: 'sk-anthropic-test',
            thinking: { type: 'adaptive' },
        });

        expect(mocks.setCloudProviderConfig).toHaveBeenCalledWith({
            provider: 'anthropic',
            model: 'claude-test',
            baseUrl: undefined,
            authentication: 'api-key',
            apiKey: 'sk-anthropic-test',
            thinking: { type: 'adaptive' },
        });
    });

    it('accepts an unauthenticated loopback compatible endpoint', async () => {
        await configureCloudProvider({
            provider: 'openai-compatible',
            model: 'qwen',
            baseUrl: 'http://localhost:1234/v1/',
            authentication: 'none',
            apiKey: '',
        });

        expect(mocks.setCloudProviderConfig).toHaveBeenCalledWith(
            expect.objectContaining({ baseUrl: 'http://localhost:1234/v1' })
        );
    });

    it('rejects IPv6 loopback provider URLs', async () => {
        await expect(
            configureCloudProvider({
                provider: 'openai-compatible',
                model: 'qwen',
                baseUrl: 'http://[::1]:11434/v1',
                authentication: 'none',
                apiKey: '',
            })
        ).rejects.toThrow('Provider base URL must use HTTPS or loopback HTTP');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('forwards an authenticated HTTPS compatible configuration with its normalized base URL', async () => {
        await configureCloudProvider({
            provider: 'openai-compatible',
            model: 'custom-model',
            baseUrl: ' https://models.example.test/v1/ ',
            authentication: 'api-key',
            apiKey: '  compatible-key  ',
        });

        expect(mocks.setCloudProviderConfig).toHaveBeenCalledWith({
            provider: 'openai-compatible',
            model: 'custom-model',
            baseUrl: 'https://models.example.test/v1',
            authentication: 'api-key',
            apiKey: '  compatible-key  ',
        });
    });

    it('invalidates cloud readiness after reconfiguration', async () => {
        mocks.llmStatusValue.value = { state: 'ready', backend: 'cloud', modelId: 'old-model' };

        await configureCloudProvider({
            provider: 'anthropic',
            model: 'claude-test',
            authentication: 'api-key',
            apiKey: 'sk-anthropic-test',
        });

        expect(mocks.llmStatusSet).toHaveBeenCalledWith({ state: 'idle' });
    });

    it('rejects empty models and insecure remote endpoints', async () => {
        await expect(
            configureCloudProvider({
                provider: 'openai',
                model: ' ',
                authentication: 'api-key',
                apiKey: 'sk-openai-test',
            })
        ).rejects.toThrow('Model cannot be empty');
        await expect(
            configureCloudProvider({
                provider: 'openai-compatible',
                model: 'model',
                baseUrl: 'http://example.com/v1',
                authentication: 'none',
                apiKey: '',
            })
        ).rejects.toThrow('Provider base URL must use HTTPS or loopback HTTP');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('rejects endpoint credentials, queries, and fragments', async () => {
        for (const baseUrl of [
            'https://user:password@example.com/v1',
            'https://example.com/v1?token=secret',
            'https://example.com/v1#provider',
        ]) {
            await expect(
                configureCloudProvider({
                    provider: 'openai-compatible',
                    model: 'model',
                    baseUrl,
                    authentication: 'none',
                    apiKey: '',
                })
            ).rejects.toThrow('Provider base URL cannot include credentials, a query, or a fragment');
        }
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('requires a nonblank first-party API key without persisting it', async () => {
        await expect(
            configureCloudProvider({
                provider: 'anthropic',
                model: 'claude-test',
                authentication: 'api-key',
                apiKey: '  ',
            })
        ).rejects.toThrow('Anthropic API key is required');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('rejects a blank OpenAI API key before repository configuration', async () => {
        await expect(
            configureCloudProvider({ provider: 'openai', model: 'gpt-test', authentication: 'api-key', apiKey: '  ' })
        ).rejects.toThrow('OpenAI API key is required');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('rejects a key when compatible authentication is explicitly disabled', async () => {
        await expect(
            configureCloudProvider({
                provider: 'openai-compatible',
                model: 'qwen',
                baseUrl: 'http://localhost:1234/v1',
                authentication: 'none',
                apiKey: 'must-not-be-forwarded',
            })
        ).rejects.toThrow('Remove the API key before connecting without authentication');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('rejects unauthenticated public HTTPS compatible configuration before repository setup', async () => {
        await expect(
            configureCloudProvider({
                provider: 'openai-compatible',
                model: 'qwen',
                baseUrl: 'https://models.example.test/v1',
                authentication: 'none',
                apiKey: '',
            })
        ).rejects.toThrow('Unauthenticated OpenAI-compatible providers require loopback HTTP');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });

    it('rejects credentialed loopback providers while preserving unauthenticated loopback', async () => {
        await expect(
            configureCloudProvider({
                provider: 'openai-compatible',
                model: 'qwen',
                baseUrl: 'http://localhost:1234/v1',
                authentication: 'api-key',
                apiKey: 'local-key',
            })
        ).rejects.toThrow('Authenticated OpenAI-compatible providers require HTTPS');
        expect(mocks.setCloudProviderConfig).not.toHaveBeenCalled();
    });
});
