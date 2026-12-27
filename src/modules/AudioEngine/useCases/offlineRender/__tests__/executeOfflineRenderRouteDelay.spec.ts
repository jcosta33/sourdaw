import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { type WebAudioOfflineBackendDeps } from '../createWebAudioOfflineBackend';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';

const mocks = vi.hoisted(() => ({
    capturedDeps: null as WebAudioOfflineBackendDeps | null,
}));

vi.mock('../tryNativeOfflineRender', () => ({
    tryNativeOfflineRender: vi.fn(async () => null),
}));

vi.mock('../createOfflineRenderBackend', () => ({
    createOfflineRenderBackend: vi.fn((deps: WebAudioOfflineBackendDeps) => {
        mocks.capturedDeps = deps;
        return {
            backendId: 'web-audio/offline',
            apply: vi.fn(),
            dispose: vi.fn(),
            getTrackStrip: vi.fn(),
            getBusStrip: vi.fn(),
            getOutputDelayNode: vi.fn(),
            getSendAutomationParams: vi.fn(),
            getDeviceEntriesByTrack: () => new Map(),
        };
    }),
}));

vi.mock('../buildOfflineWebAudioGraph', () => ({
    buildOfflineWebAudioGraph: vi.fn(async () => ({
        trackStripsById: new Map(),
        sendAutomationParamsByTrack: new Map(),
        deviceEntriesByTrack: new Map(),
    })),
}));

vi.mock('../scheduleOfflineMix', () => ({
    scheduleOfflineMix: vi.fn(async ({ offlineCtx }: { offlineCtx: { length: number; sampleRate: number } }) => ({
        length: offlineCtx.length,
        sampleRate: offlineCtx.sampleRate,
        numberOfChannels: 2,
        getChannelData: () => new Float32Array(offlineCtx.length),
    })),
}));

vi.mock('../cropHistoryFromRenderedBuffer', () => ({
    cropHistoryFromRenderedBuffer: vi.fn(({ buffer }: { buffer: AudioBuffer }) => buffer),
}));

const { executeOfflineRender } = await import('../executeOfflineRender');

function makeTrack(overrides: Partial<Track> & Pick<Track, 'id' | 'name' | 'kind'>): Track {
    return {
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#fff',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'off',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt',
        alternatives: [{ id: 'alt', name: 'Alternative', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    };
}

function makeProject(): OfflineRenderProjectSource {
    const trackR = makeTrack({
        id: 'track-r',
        name: 'Right',
        kind: 'audio',
        outputId: 'master',
        sends: [
            { busId: 'fast-bus', level: 0.5, preFader: false },
            { busId: 'slow-bus', level: 0.5, preFader: false },
        ],
    });
    const fastBus = makeTrack({ id: 'fast-bus', name: 'Fast', kind: 'bus', outputId: 'master' });
    const slowBus = makeTrack({
        id: 'slow-bus',
        name: 'Slow',
        kind: 'bus',
        outputId: 'master',
        devices: [
            {
                id: 'bus-comp',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: {},
            },
        ],
    });
    return {
        tracks: { tracks: [trackR, fastBus, slowBus], selectedTrackId: null },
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
}

describe('executeOfflineRender route-delay wiring', () => {
    beforeEach(() => {
        mocks.capturedDeps = null;
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat,
            beatAtSecondsFromAnchor,
        });
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        configureOfflineYeastMidiProcessing({ createProcessor: () => () => [] });
        vi.stubGlobal(
            'OfflineAudioContext',
            class MockOfflineAudioContext {
                public readonly destination = {};
                constructor(
                    public readonly numberOfChannels: number,
                    public readonly length: number,
                    public readonly sampleRate: number
                ) {}
                createGain() {
                    return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
                }
            }
        );
    });

    it('passes getOutputRouteDelaySeconds and getSendRouteDelaySeconds bound to captured latency and sampleRate', async () => {
        const sampleRate = 48_000;
        await executeOfflineRender(() =>
            captureOfflineRenderInput({ durationBeats: 4, sampleRate }, { project: makeProject() })
        );

        expect(mocks.capturedDeps?.getOutputRouteDelaySeconds).toBeTypeOf('function');
        expect(mocks.capturedDeps?.getSendRouteDelaySeconds).toBeTypeOf('function');
        expect(mocks.capturedDeps?.getOutputRouteDelaySeconds?.('track-r')).toBeCloseTo(288 / sampleRate, 10);
        expect(mocks.capturedDeps?.getSendRouteDelaySeconds?.('track-r', 'fast-bus')).toBeCloseTo(288 / sampleRate, 10);
        expect(mocks.capturedDeps?.getSendRouteDelaySeconds?.('track-r', 'slow-bus')).toBe(0);
    });
});
