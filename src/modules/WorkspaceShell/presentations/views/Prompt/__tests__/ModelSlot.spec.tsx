import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    aiBackendPreferenceStore,
    hostedLlmProviderStatusStore,
    type LlmEngineStatus,
    llmStatusStore,
    machineMemoryStore,
} from '#/modules/AiRuntime/stores';
import { configureCloudProvider, removeCloudProvider } from '#/modules/AiRuntime/useCases';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { detectCapabilities } from '#/modules/BrowserAi/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { pickedLocalModelStore } from '../../../../stores/pickedLocalModelStore';
import { ModelSlot } from '../ModelSlot';

type CapabilityReport = Extract<NonNullable<typeof capabilityStore.value>, { phase: 'done' }>['report'];

const openPreferencesSection = vi.hoisted(() => vi.fn());
const initEngine = vi.hoisted(() => vi.fn());
const isLlmAvailable = vi.hoisted(() => vi.fn());
const releaseAdmission = vi.hoisted(() => ({ webLlm: true }));

vi.mock('../../../../useCases/dialogs/openPreferencesSection', () => ({ openPreferencesSection }));

vi.mock('#/infra/release/modelReleaseAdmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/release/modelReleaseAdmission')>();
    return {
        MODEL_RELEASE_ADMISSION: {
            ...actual.MODEL_RELEASE_ADMISSION,
            get webLlm() {
                return releaseAdmission.webLlm;
            },
        },
    };
});

// Only the load itself is stubbed: the backend is resolved through the real admission chain.
vi.mock('#/modules/AiRuntime/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/useCases')>()),
    initEngine,
    isLlmAvailable,
}));

const STANDARD = 'Qwen3-4B-q4f16_1-MLC';
const PRO = 'Qwen3-8B-q4f16_1-MLC';
const LIGHT = 'Qwen3-1.7B-q4f16_1-MLC';
const LARGE = 'Llama-3.1-70B-Instruct-q3f16_1-MLC';
const CONSENT = { webLlmDownloadConsent: true };

function admitWebGpu(): void {
    capabilityStore.set({
        phase: 'done',
        report: {
            capability: 'supported',
            webGpu: { status: 'supported' },
            webGpuTier: 'not-measured',
            crossOriginIsolated: true,
            workerAvailable: true,
            opfsAvailable: true,
            inference: { status: 'not-measured', reason: 'not-requested' },
            detectedAt: 0,
        },
    });
}

function refuseWebGpu(): void {
    capabilityStore.set({
        phase: 'done',
        report: {
            capability: 'unsupported-browser',
            webGpu: { status: 'unavailable', reason: 'adapter-unavailable' },
            webGpuTier: 'not-measured',
            crossOriginIsolated: true,
            workerAvailable: true,
            opfsAvailable: true,
            inference: { status: 'not-measured', reason: 'no-webgpu' },
            detectedAt: 0,
        },
    });
}

async function withHostedProvider(body: () => void): Promise<void> {
    await act(async () => {
        await configureCloudProvider({
            provider: 'openai-compatible',
            model: 'local-hosted-model',
            baseUrl: 'http://localhost:1234/v1',
            authentication: 'none',
            apiKey: '',
        });
        aiBackendPreferenceStore.set('cloud');
    });
    try {
        body();
    } finally {
        await act(async () => {
            aiBackendPreferenceStore.set('auto');
            await removeCloudProvider();
        });
    }
}

const modelKey = (name: string): HTMLElement => screen.getByRole('button', { name });

const lampOf = (key: HTMLElement): Element | null =>
    key.querySelector('[data-slot="pick-value"] > [aria-hidden="true"]');

const openMenu = (name: string): HTMLElement => {
    fireEvent.click(modelKey(name));
    return screen.getByRole('dialog');
};

const downloadKey = (): HTMLElement | null => screen.queryByRole('button', { name: /^Download and load/ });

const retryKey = (): HTMLElement | null => screen.queryByRole('button', { name: 'Retry' });

const localRows = (): HTMLElement | null => screen.queryByRole('group', { name: 'Local models' });

const setStatus = (status: LlmEngineStatus): void => {
    act(() => {
        llmStatusStore.set(status);
    });
};

beforeEach(() => {
    releaseAdmission.webLlm = true;
    admitWebGpu();
    transportStore.set(defaultTransportState);
    recordingStartStore.set(false);
    llmStatusStore.set({ state: 'idle' });
    // Settled, so the mount-time read is a no-op for cases that are not about the reading.
    machineMemoryStore.set({ state: 'unavailable' });
    pickedLocalModelStore.set({ modelId: null });
    aiBackendPreferenceStore.set('auto');
    hostedLlmProviderStatusStore.set(null);
    openPreferencesSection.mockClear();
    initEngine.mockClear();
    isLlmAvailable.mockReturnValue(true);
});

afterEach(() => {
    Container.clear();
    transportStore.set(defaultTransportState);
    recordingStartStore.set(false);
});

describe('ModelSlot with no backend', () => {
    it('reads Checking and cannot be opened while the capability is being detected', () => {
        capabilityStore.set({ phase: 'detecting' });
        render(<ModelSlot />);
        const key = modelKey('Model: Checking…');

        fireEvent.click(key);

        expect(key).toBeDisabled();
        expect(key).toHaveTextContent('Checking…');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('reads None and offers a hosted model and the reason, with no rows and no download', () => {
        refuseWebGpu();
        render(<ModelSlot />);

        const menu = openMenu('Model: None');

        expect(menu).toHaveTextContent('No configured AI backend is available');
        expect(localRows()).not.toBeInTheDocument();
        expect(downloadKey()).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Use a hosted model…' }));
        expect(openPreferencesSection).toHaveBeenCalledWith({ section: 'ai' });
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('stays openable under the hosted preference while the capability is still being detected', () => {
        capabilityStore.set({ phase: 'detecting' });
        aiBackendPreferenceStore.set('cloud');
        render(<ModelSlot />);

        expect(openMenu('Model: None')).toHaveTextContent('Configure a hosted AI provider in Preferences');
    });

    it('shows a failed load as a plain None with the reason, and offers no retry', () => {
        refuseWebGpu();
        llmStatusStore.set({ state: 'error', message: 'No AI backend available' });
        render(<ModelSlot />);

        const menu = openMenu('Model: None');

        expect(lampOf(modelKey('Model: None'))).toBeNull();
        expect(menu).toHaveTextContent('No configured AI backend is available');
        expect(retryKey()).not.toBeInTheDocument();
    });

    it('says the browser needs WebGPU under the browser preference on a machine without it', () => {
        refuseWebGpu();
        aiBackendPreferenceStore.set('webllm');
        render(<ModelSlot />);

        expect(openMenu('Model: None')).toHaveTextContent('Browser WebLLM requires WebGPU support');
    });

    it('says no browser model is admitted under the browser preference once the release withholds it', () => {
        releaseAdmission.webLlm = false;
        aiBackendPreferenceStore.set('webllm');
        render(<ModelSlot />);

        expect(openMenu('Model: None')).toHaveTextContent('No browser language model is admitted in this release');
    });

    it('shows the timeout reason and Check again in the menu, transitioning to local models on retry', async () => {
        const supportedReport: CapabilityReport = {
            capability: 'supported',
            webGpu: { status: 'supported' },
            webGpuTier: 'not-measured',
            crossOriginIsolated: true,
            workerAvailable: true,
            opfsAvailable: true,
            inference: { status: 'not-measured', reason: 'not-requested' },
            detectedAt: 0,
        };
        const detectCapabilitiesRepo = vi
            .fn<(input: { forceRefresh: boolean; measureInference: boolean }) => Promise<CapabilityReport>>()
            .mockResolvedValue(supportedReport);
        injectDependencies(detectCapabilities, {
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            detectCapabilitiesRepo,
        });
        capabilityStore.set({ phase: 'timed-out' });
        render(<ModelSlot />);

        const menu = openMenu('Model: None');

        expect(menu).toHaveTextContent("Couldn't check the graphics card yet.");
        const checkAgainButton = screen.getByRole('button', { name: 'Check again' });
        expect(checkAgainButton).toBeEnabled();

        await act(async () => {
            fireEvent.click(checkAgainButton);
        });

        expect(detectCapabilitiesRepo).toHaveBeenCalledExactlyOnceWith({
            forceRefresh: true,
            measureInference: false,
        });
        openMenu('Model: None');
        expect(localRows()).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Download and load Standard' })).toBeInTheDocument();
    });

    it.each([
        ['playback', () => transportStore.set({ ...defaultTransportState, isPlaying: true })],
        ['recording', () => transportStore.set({ ...defaultTransportState, isRecording: true })],
        ['recording start', () => recordingStartStore.set(true)],
    ])('disables Check again in the menu during %s', (_label, enterBusyState) => {
        capabilityStore.set({ phase: 'timed-out' });
        enterBusyState();
        render(<ModelSlot />);

        openMenu('Model: None');

        const checkAgainButton = screen.getByRole('button', { name: 'Check again' });
        expect(checkAgainButton).toBeDisabled();
        expect(checkAgainButton).toHaveAttribute(
            'title',
            'Stop playback or recording before checking the graphics card'
        );
    });
});

describe('ModelSlot while idle', () => {
    it('reads None and loads the selected local model from the menu', () => {
        render(<ModelSlot />);
        const menu = openMenu('Model: None');

        expect(menu).toHaveAccessibleName('AI Model Setup');
        expect(localRows()).toBeInTheDocument();
        expect(screen.getByText(/^Downloads and verifies this model/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Download and load Standard' }));

        expect(initEngine).toHaveBeenCalledExactlyOnceWith(STANDARD, CONSENT);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('loads nothing when no backend can take the load', () => {
        isLlmAvailable.mockReturnValue(false);
        render(<ModelSlot />);
        openMenu('Model: None');

        fireEvent.click(screen.getByRole('button', { name: 'Download and load Standard' }));

        expect(initEngine).not.toHaveBeenCalled();
    });

    it('reads the configured hosted model, with no rows and no download', async () => {
        await withHostedProvider(() => {
            render(<ModelSlot />);

            const menu = openMenu('Model: local-hosted-model');

            expect(menu).toHaveTextContent('OpenAI-compatible · local-hosted-model');
            expect(menu).toHaveTextContent('Configured credentials are verified on the first request.');
            expect(localRows()).not.toBeInTheDocument();
            expect(downloadKey()).not.toBeInTheDocument();
            expect(retryKey()).not.toBeInTheDocument();
        });
    });

    it('fills its cell, carries its value as hover text and announces nothing', () => {
        render(<ModelSlot />);
        const key = modelKey('Model: None');

        expect(key).toHaveClass('w-full');
        expect(key.parentElement).toHaveClass('flex');
        expect(key).toHaveAttribute('title', 'Model: None');
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('follows the preference and the hosted provider when they change after mounting', async () => {
        render(<ModelSlot />);
        expect(modelKey('Model: None')).toBeInTheDocument();

        await withHostedProvider(() => {
            const menu = openMenu('Model: local-hosted-model');

            expect(menu).toHaveTextContent('OpenAI-compatible · local-hosted-model');
            expect(localRows()).not.toBeInTheDocument();
        });
    });
});

describe('ModelSlot while loading', () => {
    const loading: LlmEngineStatus = { state: 'loading', progress: 0.42, text: 'Fetching weights' };

    it('reads the percentage and offers neither a load nor a cancel', () => {
        llmStatusStore.set(loading);
        render(<ModelSlot />);
        expect(modelKey('Model: 42%')).toHaveAttribute('title', 'Fetching weights');

        const menu = openMenu('Model: 42%');

        expect(menu).toHaveTextContent('Loading, 42%');
        expect(localRows()).toBeInTheDocument();
        expect(downloadKey()).not.toBeInTheDocument();
        expect(retryKey()).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Cancel|Unload/ })).not.toBeInTheDocument();
    });
});

describe('ModelSlot when a model is ready', () => {
    it('reads the model’s name and unloads it from the menu', () => {
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: PRO });
        render(<ModelSlot />);

        const menu = openMenu('Model: Pro');

        expect(menu).toHaveTextContent('Pro is loaded, ~10.3 GB');
        fireEvent.click(screen.getByRole('button', { name: 'Unload' }));
        expect(llmStatusStore.value).toEqual({ state: 'idle' });
        expect(modelKey('Model: None')).toBeInTheDocument();
    });

    it('reads the id of a local model it has no name for', () => {
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: 'webllm-llama-3-8b' });
        render(<ModelSlot />);

        const key = modelKey('Model: webllm-llama-3-8b');
        expect(key).toHaveTextContent('webllm-llama-3-8b');
        expect(key).toHaveAttribute('title', 'Model: webllm-llama-3-8b');
    });

    it('reads the hosted model id and keeps the unload key', () => {
        llmStatusStore.set({ state: 'ready', backend: 'cloud', modelId: 'claude-hosted-model' });
        render(<ModelSlot />);

        openMenu('Model: claude-hosted-model');

        expect(screen.getByRole('button', { name: 'Unload' })).toBeInTheDocument();
        expect(localRows()).not.toBeInTheDocument();
    });
});

describe('ModelSlot while a turn is answering', () => {
    it('names the local model, cannot be opened and announces who is answering', () => {
        render(<ModelSlot />);
        const announcement = screen.getByRole('status');
        expect(announcement).toBeEmptyDOMElement();

        setStatus({ state: 'generating', backend: 'webllm', modelId: PRO });
        const key = modelKey('Model: Pro');
        fireEvent.click(key);

        expect(key).toBeDisabled();
        expect(key).toHaveAttribute('title', 'Answering with Browser · Pro');
        expect(key.parentElement).toHaveAttribute('title', 'Answering with Browser · Pro');
        expect(announcement).toHaveTextContent('Answering with Browser · Pro');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('closes an open menu for good when a turn starts answering', () => {
        llmStatusStore.set({ state: 'ready', backend: 'webllm', modelId: PRO });
        render(<ModelSlot />);
        openMenu('Model: Pro');

        setStatus({ state: 'generating', backend: 'webllm', modelId: PRO });
        setStatus({ state: 'ready', backend: 'webllm', modelId: PRO });

        expect(modelKey('Model: Pro')).toBeEnabled();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('names the hosted model and its provider', () => {
        llmStatusStore.set({
            state: 'generating',
            backend: 'cloud',
            provider: 'anthropic',
            modelId: 'claude-hosted-model',
        });
        render(<ModelSlot />);

        expect(modelKey('Model: claude-hosted-model')).toBeDisabled();
        expect(screen.getByRole('status')).toHaveTextContent('Answering with Anthropic · claude-hosted-model');
    });
});

describe('ModelSlot after a failure', () => {
    const failed: LlmEngineStatus = { state: 'error', message: 'The model download failed.' };
    const openFailedMenu = (): HTMLElement => openMenu('Model: None, load failed');

    it('reads None with a red lamp and the message, and Retry loads the selected model', () => {
        llmStatusStore.set(failed);
        render(<ModelSlot />);
        const key = modelKey('Model: None, load failed');
        expect(key).toHaveTextContent(/^Model ?None$/);
        expect(key).toHaveAttribute('title', 'The model download failed.');
        expect(lampOf(key)).toHaveClass('bg-[var(--color-state-danger)]');

        openFailedMenu();

        expect(screen.getByRole('alert')).toHaveTextContent('The model download failed.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(initEngine).toHaveBeenCalledExactlyOnceWith(STANDARD, CONSENT);
    });

    it('offers the download, not a retry, for a model the user picked', () => {
        pickedLocalModelStore.set({ modelId: LIGHT });
        llmStatusStore.set(failed);
        render(<ModelSlot />);

        openFailedMenu();

        expect(retryKey()).not.toBeInTheDocument();
        expect(screen.getByText(/^Downloads and verifies this model/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Download and load Light' }));
        expect(initEngine).toHaveBeenCalledExactlyOnceWith(LIGHT, CONSENT);
    });

    it('shows a licensed model’s notice and legal links beside its download', () => {
        machineMemoryStore.set({ state: 'known', totalBytes: 64_000_000_000, gpuBudgetBytes: 48_000_000_000 });
        pickedLocalModelStore.set({ modelId: LARGE });
        llmStatusStore.set(failed);
        render(<ModelSlot />);

        openFailedMenu();

        expect(screen.getByText(/^Downloads and verifies this model/)).toHaveTextContent(/Built with Llama/);
        expect(screen.getByRole('button', { name: 'Legal notices' })).toBeInTheDocument();
        expect(retryKey()).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Download and load Large' }));
        expect(initEngine).toHaveBeenCalledExactlyOnceWith(LARGE, CONSENT);
    });

    it('retries a model refused for storage', () => {
        llmStatusStore.set({
            state: 'error',
            message: 'Not enough room for the Standard model.',
            refusal: {
                reason: 'insufficient-storage',
                modelId: STANDARD,
                requiredBytes: 2_280_000_000,
                availableBytes: 1_200_000_000,
            },
        });
        render(<ModelSlot />);

        const menu = openFailedMenu();

        expect(menu).toHaveAccessibleName('AI Model Refused');
        expect(screen.getByRole('alert')).toHaveTextContent('Not enough room for the Standard model.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(initEngine).toHaveBeenCalledExactlyOnceWith(STANDARD, CONSENT);
    });

    it('offers no retry for a GPU feature this machine lacks', () => {
        llmStatusStore.set({
            state: 'error',
            message: 'This GPU lacks shader-f16.',
            refusal: { reason: 'shader-f16-unavailable', modelId: STANDARD },
        });
        render(<ModelSlot />);

        openFailedMenu();

        expect(screen.getByRole('alert')).toHaveTextContent('This GPU lacks shader-f16.');
        expect(retryKey()).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Download and load Standard' })).toBeInTheDocument();
    });

    it('says no local model fits and offers no load', () => {
        machineMemoryStore.set({ state: 'known', totalBytes: 1_000_000_000, gpuBudgetBytes: null });
        llmStatusStore.set(failed);
        render(<ModelSlot />);

        const menu = openFailedMenu();

        expect(menu).toHaveTextContent('no local model fits');
        expect(screen.getByRole('alert')).toHaveTextContent('The model download failed.');
        expect(retryKey()).not.toBeInTheDocument();
        expect(downloadKey()).not.toBeInTheDocument();
    });

    it('retries the hosted provider without a model id', async () => {
        await withHostedProvider(() => {
            llmStatusStore.set({ state: 'error', message: 'The hosted model did not answer.' });
            render(<ModelSlot />);
            openFailedMenu();
            expect(screen.getByRole('alert')).toHaveTextContent('The hosted model did not answer.');
            expect(downloadKey()).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

            expect(initEngine).toHaveBeenCalledExactlyOnceWith(undefined, CONSENT);
        });
    });
});
