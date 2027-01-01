import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { capabilityStore } from '#/modules/BrowserAi/stores';
import { detectCapabilities } from '#/modules/BrowserAi/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { ChatPanel } from '../ChatPanel';

vi.mock('../chatPanel/ChatPanelView', () => ({
    ChatPanelView: () => <div data-testid="chat-panel-view" />,
}));

vi.mock('../chatPanel/useChatPanelController', () => ({
    useChatPanelController: () => ({}),
}));

vi.mock('../../../useCases/getAgentRunControlProjection', () => ({
    agentRunControls: { listDecisions: () => [] },
}));

vi.mock('../../../useCases/selectRetainedSectionRenderManualReviews', () => ({
    selectRetainedSectionRenderManualReviews: () => [],
}));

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

describe('ChatPanel GPU probe retry on mount', () => {
    let detectCapabilitiesRepo: ReturnType<typeof vi.fn<DetectCapabilitiesRepo>>;

    beforeEach(() => {
        capabilityStore.set({ phase: 'idle' });
        transportStore.set({ ...defaultTransportState });
        recordingStartStore.set(false);
        detectCapabilitiesRepo = vi.fn<DetectCapabilitiesRepo>().mockResolvedValue(supportedReport);
        injectDependencies(detectCapabilities, {
            logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            detectCapabilitiesRepo,
        });
    });

    afterEach(() => {
        Container.clear();
        capabilityStore.set({ phase: 'idle' });
        transportStore.set({ ...defaultTransportState });
        recordingStartStore.set(false);
    });

    it('retries the GPU probe on mount when timed out and transport is idle', async () => {
        capabilityStore.set({ phase: 'timed-out' });

        await act(async () => {
            render(<ChatPanel />);
        });

        expect(detectCapabilitiesRepo).toHaveBeenCalledExactlyOnceWith({
            forceRefresh: true,
            measureInference: false,
        });
        expect(capabilityStore.value).toEqual({ phase: 'done', report: supportedReport });
    });

    it('does not retry on mount while playback is active', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        await act(async () => {
            render(<ChatPanel />);
        });

        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
        expect(capabilityStore.value).toEqual({ phase: 'timed-out' });
    });

    it('does not retry on mount while recording is active', async () => {
        capabilityStore.set({ phase: 'timed-out' });
        transportStore.set({ ...defaultTransportState, isRecording: true });

        await act(async () => {
            render(<ChatPanel />);
        });

        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
        expect(capabilityStore.value).toEqual({ phase: 'timed-out' });
    });

    it('does not retry on mount when hardware is settled unsupported', async () => {
        capabilityStore.set({ phase: 'done', report: unsupportedReport });

        await act(async () => {
            render(<ChatPanel />);
        });

        expect(detectCapabilitiesRepo).not.toHaveBeenCalled();
    });
});
