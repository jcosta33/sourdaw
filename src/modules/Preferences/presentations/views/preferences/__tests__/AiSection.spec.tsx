import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AiSection } from '../AiSection';

import type { hostedLlmProviderStatusStore } from '#/modules/AiRuntime/stores';

type HostedProviderStatus = typeof hostedLlmProviderStatusStore.value;

// These catalog values are sentinels that cannot appear anywhere in the component's
// own source (unlike a real Claude model id). That is what makes the parity test
// below load-bearing: if the component ever reverts to a hardcoded model list,
// these sentinels catch it because they could not have come from anywhere but this
// mock.
const mocks = vi.hoisted(() => ({
    admission: { webLlm: true },
    backendPreference: { value: 'auto' },
    catalogModelA: { value: 'catalog-model-a', label: 'Catalog Model A — Recommended' },
    catalogModelB: { value: 'catalog-model-b', label: 'Catalog Model B' },
    configureCloudProvider: vi.fn(),
    hostedProvider: {
        value: null as HostedProviderStatus,
    },
    isDesktop: true,
    llmStatus: { value: { state: 'idle' } },
    removeCloudProvider: vi.fn(),
    resolveBackend: vi.fn(() => 'none'),
    setAiBackendPreference: vi.fn(),
}));

vi.mock('#/infra/release/modelReleaseAdmission', () => ({
    MODEL_RELEASE_ADMISSION: mocks.admission,
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: (_store: unknown, fallback: unknown) => {
        if (fallback === 'auto') {
            return mocks.backendPreference.value;
        }
        if (fallback === null) {
            return mocks.hostedProvider.value;
        }
        return mocks.llmStatus.value;
    },
}));

vi.mock('#/modules/AiRuntime/stores', () => ({
    aiBackendPreferenceStore: {},
    hostedLlmProviderStatusStore: {},
    llmStatusStore: {},
}));

// This tuple literal mirrors HOSTED_REASONING_EFFORTS, and the thinking minimum mirrors
// HOSTED_ANTHROPIC_THINKING_MIN_BUDGET_TOKENS; keep them equal.
vi.mock('#/modules/AiRuntime/useCases', () => ({
    configureCloudProvider: mocks.configureCloudProvider,
    getDefaultHostedAnthropicModel: () => mocks.catalogModelA.value,
    HOSTED_ANTHROPIC_THINKING_MIN_BUDGET_TOKENS: 1024,
    HOSTED_REASONING_EFFORTS: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    listHostedAnthropicModels: () => [mocks.catalogModelA, mocks.catalogModelB],
    removeCloudProvider: mocks.removeCloudProvider,
    resolveBackend: mocks.resolveBackend,
    setAiBackendPreference: mocks.setAiBackendPreference,
}));

vi.mock('#/modules/BrowserAi/presentations/views', () => ({
    CapabilityReportPanel: () => <div data-testid="capability-report-panel" />,
    ModelManagerPanel: () => <div data-testid="model-manager-panel" />,
}));

vi.mock('#/utils/platformCapabilities', () => ({
    getPlatformCapabilities: () => ({ isDesktopApp: mocks.isDesktop }),
}));

describe('AiSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.admission.webLlm = true;
        mocks.backendPreference.value = 'auto';
        mocks.hostedProvider.value = null;
        mocks.isDesktop = true;
        mocks.llmStatus.value = { state: 'idle' };
        mocks.resolveBackend.mockReturnValue('none');
    });

    it('offers Browser WebLLM alongside desktop hosted selection', () => {
        render(<AiSection />);

        expect(screen.getByRole('option', { name: 'Automatic' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Browser WebLLM' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Hosted provider' })).toBeInTheDocument();
        expect(screen.getByLabelText('AI execution backend')).toHaveAccessibleDescription(
            'Automatic uses WebLLM in this browser only. Local models answer questions in chat; select a hosted provider explicitly to edit the project.'
        );
        expect(screen.queryByText(/No local language model is admitted in this release/)).not.toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('AI execution backend'), { target: { value: 'webllm' } });
        expect(mocks.setAiBackendPreference).toHaveBeenCalledWith('webllm');
    });

    it('lists the hosted Anthropic model catalog and defaults to its first entry', () => {
        render(<AiSection />);

        expect(screen.getByRole('option', { name: mocks.catalogModelA.label })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: mocks.catalogModelB.label })).toBeInTheDocument();
        expect(screen.getByLabelText('Hosted AI model')).toHaveValue(mocks.catalogModelA.value);
    });

    it('passes a desktop API-key draft only to hosted-provider configuration and clears it after connecting', async () => {
        render(<AiSection />);

        const apiKey = screen.getByLabelText('Hosted AI API key');
        expect(apiKey).toHaveAttribute('type', 'password');
        expect(apiKey).toHaveAttribute('autocomplete', 'new-password');
        expect(
            screen.getByText(
                'Sent once to create an in-memory native session. Never saved: enter it again after restarting Sourdaw.'
            )
        ).toBeInTheDocument();
        expect(screen.getByText('Not configured')).toBeInTheDocument();
        expect(screen.getByText('None')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
        fireEvent.change(apiKey, { target: { value: 'sk-test-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledExactlyOnceWith({
                provider: 'anthropic',
                model: mocks.catalogModelA.value,
                baseUrl: undefined,
                authentication: 'api-key',
                apiKey: 'sk-test-key',
            });
        });
        expect(apiKey).toHaveValue('');
        expect(screen.queryByRole('option', { name: /native/i })).not.toBeInTheDocument();
    });

    it('keeps the progress word readable while the provider is connecting', () => {
        mocks.configureCloudProvider.mockReturnValueOnce(new Promise<never>(() => undefined));
        render(<AiSection />);

        fireEvent.change(screen.getByLabelText('Hosted AI API key'), { target: { value: 'sk-test-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        expect(screen.getByText('Connecting…')).toHaveClass('text-text-secondary!');
    });

    it('preserves an API-key draft when connecting fails', async () => {
        mocks.configureCloudProvider.mockRejectedValueOnce(new Error('Credential was rejected'));
        render(<AiSection />);

        const apiKey = screen.getByLabelText('Hosted AI API key');
        fireEvent.change(apiKey, { target: { value: 'sk-retry-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        expect(await screen.findByRole('alert')).toHaveTextContent('Credential was rejected');
        expect(apiKey).toHaveValue('sk-retry-key');
    });

    it('clears the API-key draft when changing provider or removing a configured provider', async () => {
        mocks.hostedProvider.value = {
            provider: 'anthropic',
            model: mocks.catalogModelA.value,
            baseUrl: null,
            authentication: 'api-key',
            reasoningEffort: null,
            thinking: null,
        };
        render(<AiSection />);

        const apiKey = screen.getByLabelText('Hosted AI API key');
        expect(screen.getByText('Configured')).toBeInTheDocument();
        expect(screen.getByText(/API-key authentication/u)).toBeInTheDocument();
        fireEvent.change(apiKey, { target: { value: 'sk-provider-change' } });
        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai' } });
        expect(apiKey).toHaveValue('');

        fireEvent.change(apiKey, { target: { value: 'sk-remove' } });
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

        await waitFor(() => {
            expect(mocks.removeCloudProvider).toHaveBeenCalledOnce();
        });
        expect(apiKey).toHaveValue('');
    });

    it('shows the reasoning effort selector only for the OpenAI provider', () => {
        render(<AiSection />);

        expect(screen.queryByLabelText('Reasoning effort')).not.toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai' } });
        expect(screen.getByLabelText('Reasoning effort')).toHaveValue('');
        expect(screen.getByRole('option', { name: 'Provider default' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'high' })).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai-compatible' } });
        expect(screen.queryByLabelText('Reasoning effort')).not.toBeInTheDocument();
    });

    it('forwards the chosen reasoning effort override when saving an OpenAI configuration', async () => {
        render(<AiSection />);

        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai' } });
        fireEvent.change(screen.getByLabelText('Reasoning effort'), { target: { value: 'high' } });
        fireEvent.change(screen.getByLabelText('Hosted AI API key'), { target: { value: 'sk-openai-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledExactlyOnceWith({
                provider: 'openai',
                model: 'gpt-5.6-terra',
                baseUrl: undefined,
                authentication: 'api-key',
                apiKey: 'sk-openai-key',
                reasoningEffort: 'high',
            });
        });
    });

    it('forwards no reasoning effort override when connecting with the selector left at Provider default', async () => {
        render(<AiSection />);

        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai' } });
        fireEvent.change(screen.getByLabelText('Hosted AI API key'), { target: { value: 'sk-openai-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledExactlyOnceWith({
                provider: 'openai',
                model: 'gpt-5.6-terra',
                baseUrl: undefined,
                authentication: 'api-key',
                apiKey: 'sk-openai-key',
                reasoningEffort: undefined,
            });
        });
    });

    it('seeds the reasoning effort selector from a configured OpenAI status and forwards it unchanged', async () => {
        mocks.hostedProvider.value = {
            provider: 'openai',
            model: 'gpt-5.6-terra',
            baseUrl: null,
            authentication: 'api-key',
            reasoningEffort: 'high',
            thinking: null,
        };
        render(<AiSection />);

        expect(screen.getByLabelText('Reasoning effort')).toHaveValue('high');

        fireEvent.change(screen.getByLabelText('Hosted AI API key'), { target: { value: 'sk-openai-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledExactlyOnceWith({
                provider: 'openai',
                model: 'gpt-5.6-terra',
                baseUrl: undefined,
                authentication: 'api-key',
                apiKey: 'sk-openai-key',
                reasoningEffort: 'high',
            });
        });
    });

    it('shows the extended thinking selector only for the Anthropic provider', () => {
        render(<AiSection />);

        expect(screen.getByLabelText('Extended thinking')).toHaveValue('');
        expect(screen.getByRole('option', { name: 'Adaptive' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Enabled (fixed budget)' })).toBeInTheDocument();
        expect(screen.queryByLabelText('Thinking budget tokens')).not.toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai' } });
        expect(screen.queryByLabelText('Extended thinking')).not.toBeInTheDocument();
    });

    it('forwards a fixed thinking budget when saving an Anthropic configuration', async () => {
        render(<AiSection />);

        fireEvent.change(screen.getByLabelText('Extended thinking'), { target: { value: 'enabled' } });
        const budget = screen.getByLabelText('Thinking budget tokens');
        expect(budget).toHaveAttribute('min', '1024');
        expect(budget).toHaveValue(4096);
        fireEvent.change(screen.getByLabelText('Hosted AI API key'), { target: { value: 'sk-anthropic-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledExactlyOnceWith({
                provider: 'anthropic',
                model: mocks.catalogModelA.value,
                baseUrl: undefined,
                authentication: 'api-key',
                apiKey: 'sk-anthropic-key',
                reasoningEffort: undefined,
                thinking: { type: 'enabled', budgetTokens: 4096 },
            });
        });
    });

    it('forwards no extended thinking when the selector is left at Provider default', async () => {
        render(<AiSection />);

        fireEvent.change(screen.getByLabelText('Hosted AI API key'), { target: { value: 'sk-anthropic-key' } });
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledExactlyOnceWith({
                provider: 'anthropic',
                model: mocks.catalogModelA.value,
                baseUrl: undefined,
                authentication: 'api-key',
                apiKey: 'sk-anthropic-key',
                reasoningEffort: undefined,
                thinking: undefined,
            });
        });
    });

    it('seeds the extended thinking selector from a configured Anthropic status', () => {
        mocks.hostedProvider.value = {
            provider: 'anthropic',
            model: mocks.catalogModelA.value,
            baseUrl: null,
            authentication: 'api-key',
            reasoningEffort: null,
            thinking: { type: 'adaptive' },
        };
        render(<AiSection />);

        expect(screen.getByLabelText('Extended thinking')).toHaveValue('adaptive');
        expect(screen.queryByLabelText('Thinking budget tokens')).not.toBeInTheDocument();
    });

    it('requires explicit unauthenticated intent for compatible endpoints and enforces the byte limit', async () => {
        render(<AiSection />);

        fireEvent.change(screen.getByLabelText('Hosted AI provider'), { target: { value: 'openai-compatible' } });
        fireEvent.change(screen.getByLabelText('Hosted AI model'), { target: { value: 'local-model' } });
        fireEvent.change(screen.getByLabelText('OpenAI-compatible base URL'), {
            target: { value: 'http://localhost:1234/v1' },
        });
        const apiKey = screen.getByLabelText('Hosted AI API key');
        expect(apiKey).toHaveAttribute('maxlength', '16384');
        fireEvent.change(apiKey, { target: { value: '😀'.repeat(4097) } });
        expect(apiKey).toHaveValue('');
        expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();

        fireEvent.change(screen.getByLabelText('OpenAI-compatible authentication'), { target: { value: 'none' } });
        expect(apiKey).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

        await waitFor(() => {
            expect(mocks.configureCloudProvider).toHaveBeenCalledWith({
                provider: 'openai-compatible',
                model: 'local-model',
                baseUrl: 'http://localhost:1234/v1',
                authentication: 'none',
                apiKey: '',
            });
        });
    });

    it('preserves explicit unauthenticated compatible configuration without a key draft', () => {
        mocks.hostedProvider.value = {
            provider: 'openai-compatible',
            model: 'local-model',
            baseUrl: 'http://localhost:1234/v1',
            authentication: 'none',
            reasoningEffort: null,
            thinking: null,
        };
        render(<AiSection />);

        expect(screen.getByLabelText('OpenAI-compatible authentication')).toHaveValue('none');
        expect(screen.getByText(/no authentication/u)).toBeInTheDocument();
        expect(screen.getByLabelText('Hosted AI API key')).toHaveValue('');
        expect(screen.getByLabelText('Hosted AI API key')).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
    });

    it('exposes no hosted credential surface in web builds', () => {
        mocks.isDesktop = false;
        render(<AiSection />);

        expect(screen.queryByRole('option', { name: 'Hosted provider' })).not.toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Browser WebLLM' })).toBeInTheDocument();
        expect(screen.queryByLabelText(/API key/u)).not.toBeInTheDocument();
        expect(screen.getByText(/Web builds never accept provider credentials/u)).toBeInTheDocument();
    });

    it('keeps Automatic selected in web builds when the persisted preference is auto', () => {
        mocks.isDesktop = false;
        mocks.backendPreference.value = 'auto';
        mocks.resolveBackend.mockReturnValue('none');

        render(<AiSection />);

        expect(screen.getByLabelText('AI execution backend')).toHaveValue('auto');
    });

    it('reflects an explicit WebLLM preference in web builds', () => {
        mocks.isDesktop = false;
        mocks.backendPreference.value = 'webllm';
        mocks.resolveBackend.mockReturnValue('none');

        render(<AiSection />);

        expect(screen.getByLabelText('AI execution backend')).toHaveValue('webllm');
    });

    it('hides Browser WebLLM and falls back to Automatic when admission is off', () => {
        mocks.admission.webLlm = false;
        mocks.isDesktop = false;

        render(<AiSection />);

        expect(screen.queryByRole('option', { name: 'Browser WebLLM' })).not.toBeInTheDocument();
        expect(screen.getByLabelText('AI execution backend')).toHaveValue('auto');
    });

    it('resolves a stale persisted WebLLM preference to Automatic when admission is off', () => {
        mocks.admission.webLlm = false;
        mocks.isDesktop = false;
        mocks.backendPreference.value = 'webllm';
        mocks.resolveBackend.mockReturnValue('webllm');

        render(<AiSection />);

        expect(screen.getByLabelText('AI execution backend')).toHaveValue('auto');
    });

    it('resolves a stale persisted cloud preference to Automatic in web builds', () => {
        mocks.isDesktop = false;
        mocks.backendPreference.value = 'cloud';
        mocks.resolveBackend.mockReturnValue('cloud');

        render(<AiSection />);

        expect(screen.getByLabelText('AI execution backend')).toHaveValue('auto');
    });

    it('shows the active backend as plain text for WebLLM and Cloud', () => {
        mocks.resolveBackend.mockReturnValue('webllm');
        const view = render(<AiSection />);
        expect(screen.getByText('Browser (WebLLM)')).toBeInTheDocument();

        mocks.hostedProvider.value = {
            provider: 'anthropic',
            model: mocks.catalogModelA.value,
            baseUrl: null,
            authentication: 'api-key',
            reasoningEffort: null,
            thinking: null,
        };
        mocks.resolveBackend.mockReturnValue('cloud');
        view.unmount();
        render(<AiSection />);
        expect(screen.getByText('Cloud (Anthropic)')).toBeInTheDocument();
    });
});
