import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { detectCapabilities } from '#/modules/BrowserAi/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { aiBackendPreferenceStore } from '../../stores/aiBackendPreferenceStore';
import { configureCloudProvider } from '../cloudApiManagement/configureCloudProvider';
import { removeCloudProvider } from '../cloudApiManagement/removeCloudProvider';
import { resolveBackend } from '../llmOrchestration/backendResolution/helpers';
import { retryBrowserAiCapabilityCheck } from '../retryBrowserAiCapabilityCheck';

type CapabilityReport = Extract<NonNullable<typeof capabilityStore.value>, { phase: 'done' }>['report'];

type DetectCapabilitiesRepo = (input: {
    forceRefresh: boolean;
    measureInference: boolean;
}) => Promise<CapabilityReport>;

const supportedReport: CapabilityReport = {
    capability: 'supported',
    webGpu: { status: 'supported' },
    webGpuTier: 'not-measured',
    crossOriginIsolated: true,
    workerAvailable: true,
    opfsAvailable: true,
    inference: { status: 'not-measured', reason: 'not-requested' },
    detectedAt: 1_800_000_000_000,
};

const unsupportedReport: CapabilityReport = {
    ...supportedReport,
    capability: 'unsupported-browser',
    webGpu: { status: 'unavailable', reason: 'adapter-unavailable' },
    inference: { status: 'not-measured', reason: 'no-webgpu' },
};

describe('retryBrowserAiCapabilityCheck', () => {
    let detectCapabilitiesRepo: ReturnType<typeof vi.fn<DetectCapabilitiesRepo>>;

    beforeEach(() => {
        capabilityStore.set({ phase: 'idle' });
        transportStore.set({ ...defaultTransportState });
        recordingStartStore.set(false);
        aiBackendPreferenceStore.set('auto');
        detectCapabilitiesRepo = vi.fn<DetectCapabilitiesRepo>().mockResolvedValue(supportedReport);
        injectDependencies(detectCapabilities, {
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            detectCapabilitiesRepo,
        });
    });

    afterEach(async () => {
        Container.clear();
        capabilityStore.set({ phase: 'idle' });
        transportStore.set({ ...defaultTransportState });
        recordingStartStore.set(false);
        aiBackendPreferenceStore.set('auto');
        await removeCloudProvider();
    });

    it('retries capability detection when timed out and transport is idle', async () => {
        capabilityStore.set({ phase: 'timed-out' });

        const result = await retryBrowserAiCapabilityCheck();

        expect(result).toBe('started');
        expect(detectCapabilitiesRepo).toHaveBeenCalledExactlyOnceWith({
            forceRefresh: true,
            measureInference: false,
        });
        expect(capabilityStore.value).toEqual({ phase: 'done', report: supportedReport });
    });

    it('skips retry during playback', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        const result = await retryBrowserAiCapabilityCheck();

        expect(result).toBe('skipped-busy');
        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
        expect(capabilityStore.value).toEqual({ phase: 'timed-out' });
    });

    it('skips retry during recording', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        transportStore.set({ ...defaultTransportState, isRecording: true });

        const result = await retryBrowserAiCapabilityCheck();

        expect(result).toBe('skipped-busy');
        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
        expect(capabilityStore.value).toEqual({ phase: 'timed-out' });
    });

    it('skips retry while recording is starting', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        recordingStartStore.set(true);

        const result = await retryBrowserAiCapabilityCheck();

        expect(result).toBe('skipped-busy');
        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
        expect(capabilityStore.value).toEqual({ phase: 'timed-out' });
    });

    it('skips retry when hardware is settled unsupported', async () => {
        capabilityStore.set({ phase: 'done', report: unsupportedReport });

        const result = await retryBrowserAiCapabilityCheck();

        expect(result).toBe('skipped-not-timed-out');
        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
    });

    it('skips retry when detection is already in progress', async () => {
        capabilityStore.set({ phase: 'detecting' });

        const result = await retryBrowserAiCapabilityCheck();

        expect(result).toBe('skipped-not-timed-out');
        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
    });

    it('does not block hosted model resolution while the startup GPU probe is timed out', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        await configureCloudProvider({
            provider: 'openai-compatible',
            model: 'hosted-test-model',
            baseUrl: 'http://localhost:1234/v1',
            authentication: 'none',
            apiKey: '',
        });
        aiBackendPreferenceStore.set('cloud');

        expect(resolveBackend()).toBe('cloud');
    });
});
