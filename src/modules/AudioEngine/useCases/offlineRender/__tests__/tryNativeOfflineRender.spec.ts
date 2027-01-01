import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { resolveOfflineMixPlan } from '../resolveOfflineMixPlan';
import { tryNativeOfflineRender } from '../tryNativeOfflineRender';

const mocks = vi.hoisted(() => ({
    renderOfflineWithNativeEngine: vi.fn(),
    selectOfflineRenderEngine: vi.fn(),
}));

vi.mock('../renderOfflineWithNativeEngine', () => ({
    renderOfflineWithNativeEngine: mocks.renderOfflineWithNativeEngine,
}));
vi.mock('../selectOfflineRenderEngine', () => ({ selectOfflineRenderEngine: mocks.selectOfflineRenderEngine }));
vi.mock('../readNativeOfflineHostedRuntime', () => ({
    readNativeOfflineHostedRuntime: vi.fn(() => ({ loadedInstanceIds: new Set<string>() })),
}));

const project: OfflineRenderProjectSource = {
    tracks: { tracks: [], selectedTrackId: null },
    midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    transport: { ...defaultTransportState, tempo: 120 },
    tempoMap: null,
    timeSignatureMap: null,
    automationLanes: [],
    takeLanes: null,
    gainEnvelopes: {},
    sidechainRoutes: [],
    grooveTemplates: null,
    chordTrack: null,
    yeastProcessorsByDevice: {},
};

describe('tryNativeOfflineRender — the region end', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat,
            beatAtSecondsFromAnchor,
        });
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });
        mocks.selectOfflineRenderEngine.mockResolvedValue({ engine: 'native/offline', transport: {} });
        mocks.renderOfflineWithNativeEngine.mockResolvedValue({ outcome: 'declined', reason: 'not under test' });
    });

    it('selects the backend against the captured rack rather than later mutations', async () => {
        const rack = [
            {
                id: 'lfo',
                name: 'Release',
                trackId: 'track',
                kind: 'lfo' as const,
                config: { kind: 'lfo' as const, waveform: 'square' as const, rate: 2, sync: true, phase: 0, depth: 1 },
                mappings: [{ targetTrackId: 'track', targetDeviceId: 'synth', targetParamId: 'release', amount: 1 }],
                enabled: true,
            },
        ];
        const input = captureOfflineRenderInput({ durationBeats: 2, modulators: rack }, { project });
        const expected = structuredClone(rack);
        rack[0]!.enabled = false;

        await tryNativeOfflineRender(input, resolveOfflineMixPlan(input), {});

        expect(mocks.selectOfflineRenderEngine).toHaveBeenCalledWith(expect.objectContaining({ modulators: expected }));
    });

    it('passes the supported receipt transport to the native render', async () => {
        const transport = {};
        const receipt = { available: true, transport, graphCapabilities: { fractionalClipFadeIntervals: true } };
        mocks.selectOfflineRenderEngine.mockResolvedValue({ engine: 'native/offline', receipt });
        const input = captureOfflineRenderInput({ durationBeats: 2 }, { project });

        await tryNativeOfflineRender(input, resolveOfflineMixPlan(input), {});

        expect(mocks.renderOfflineWithNativeEngine.mock.calls[0]?.[0].transport).toBe(transport);
        expect(mocks.renderOfflineWithNativeEngine.mock.calls[0]?.[0].receipt).toBe(receipt);
    });

    it('hands the native render the region end, not the tail-inclusive duration', async () => {
        // A 1 s region (2 beats at 120 BPM) followed by a 2 s tail.
        const input = captureOfflineRenderInput({ durationBeats: 2, tailSeconds: 2, sampleRate: 48_000 }, { project });
        const plan = resolveOfflineMixPlan(input);

        await tryNativeOfflineRender(input, plan, {});

        expect(mocks.renderOfflineWithNativeEngine).toHaveBeenCalledWith(
            expect.objectContaining({ durationSeconds: 3, regionEndSeconds: 1 })
        );
    });
});
