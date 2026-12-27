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
import { getCompensationDelay } from '../../latencyCompensation/compensation/getCompensationDelay';
import { getOutputRouteDelaySeconds } from '../../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { getSendRouteDelaySeconds } from '../../latencyCompensation/compensation/getSendRouteDelaySeconds';
import { buildOfflineWebAudioGraph } from '../buildOfflineWebAudioGraph';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { createWebAudioOfflineBackend } from '../createWebAudioOfflineBackend';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { resolveOfflineMixPlan } from '../resolveOfflineMixPlan';

type FakeParam = { value: number; setValueAtTime: ReturnType<typeof vi.fn>; setTargetAtTime: ReturnType<typeof vi.fn> };
type FakeNode = {
    kind: string;
    gain?: FakeParam;
    pan?: FakeParam;
    delayTime?: FakeParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function makeParam(value = 0): FakeParam {
    return { value, setValueAtTime: vi.fn(), setTargetAtTime: vi.fn() };
}

function makeNode(kind: string): FakeNode {
    const node: FakeNode = { kind, connect: vi.fn(), disconnect: vi.fn() };
    if (kind === 'gain') {
        node.gain = makeParam(1);
    }
    if (kind === 'pan') {
        node.pan = makeParam(0);
    }
    if (kind === 'delay') {
        node.delayTime = makeParam(0);
    }
    return node;
}

function makeFakeOfflineContext(sampleRate = 48_000) {
    const delays: FakeNode[] = [];
    const context = {
        sampleRate,
        createGain: vi.fn(() => makeNode('gain')),
        createStereoPanner: vi.fn(() => makeNode('pan')),
        createChannelMerger: vi.fn(() => makeNode('merger')),
        createDynamicsCompressor: vi.fn(() => ({
            threshold: makeParam(-24),
            knee: makeParam(30),
            ratio: makeParam(12),
            attack: makeParam(0.003),
            release: makeParam(0.25),
            connect: vi.fn(),
            disconnect: vi.fn(),
        })),
        createDelay: vi.fn(() => {
            const delay = makeNode('delay');
            delays.push(delay);
            return delay;
        }),
    };
    return { context, delays };
}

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

function makeProject(compressorBypassed: boolean): OfflineRenderProjectSource {
    const trackL = makeTrack({ id: 'track-l', name: 'Left', kind: 'audio', outputId: 'master' });
    const trackR = makeTrack({
        id: 'track-r',
        name: 'Right',
        kind: 'audio',
        outputId: 'master',
        sends: [{ busId: 'bus-b', level: 0.25, preFader: false }],
    });
    const busB = makeTrack({
        id: 'bus-b',
        name: 'Bus B',
        kind: 'bus',
        outputId: 'master',
        devices: [
            {
                id: 'bus-comp',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: compressorBypassed,
                parameterValues: {},
            },
        ],
    });
    return {
        tracks: { tracks: [trackL, trackR, busB], selectedTrackId: null },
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

describe('PDC loop export parity (#8997)', () => {
    beforeEach(() => {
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
    });

    it('aligns a loop export starting on a hit (startBeat > 0) with 288-frame compensation head and output route delay', async () => {
        const sampleRate = 48_000;
        const input = captureOfflineRenderInput(
            { startBeat: 4, durationBeats: 4, sampleRate },
            { project: makeProject(false) }
        );
        const plan = resolveOfflineMixPlan(input, undefined, { printsCompensationHead: true });

        expect(plan.compensationHeadFrameCount).toBe(288);
        expect(getCompensationDelay('track-l', undefined, undefined, input.scheduling.latency)).toBeCloseTo(
            288 / sampleRate,
            10
        );
        expect(getCompensationDelay('track-r', undefined, undefined, input.scheduling.latency)).toBe(0);

        const { context, delays } = makeFakeOfflineContext(sampleRate);
        const master = makeNode('master');
        const backend = createWebAudioOfflineBackend({
            context: context as unknown as OfflineAudioContext,
            masterNode: master as unknown as AudioNode,
            deviceLatencyMs: input.scheduling.latency.deviceLatencyMs,
            getOutputRouteDelaySeconds: (trackId) =>
                getOutputRouteDelaySeconds(trackId, sampleRate, { input: input.scheduling.latency }),
            getSendRouteDelaySeconds: (sourceTrackId, busId) =>
                getSendRouteDelaySeconds(sourceTrackId, busId, sampleRate, { input: input.scheduling.latency }),
        });

        try {
            await buildOfflineWebAudioGraph({
                input,
                plan,
                offlineCtx: context as unknown as OfflineAudioContext,
                backend,
                masterNode: master as unknown as AudioNode,
            });

            expect(backend.getOutputDelayNode('track-l')).toBeUndefined();
            expect(backend.getOutputDelayNode('bus-b')).toBeUndefined();
            const trackRDelay = backend.getOutputDelayNode('track-r');
            expect(trackRDelay).toBeDefined();
            expect(trackRDelay!.delayTime.value).toBeCloseTo(288 / sampleRate, 10);
            expect(delays).toHaveLength(1);
            expect(context.createDelay).toHaveBeenCalledTimes(1);
        } finally {
            backend.dispose();
        }
    });

    it('allocates zero DelayNodes when the bus compressor is bypassed (equal-route parity)', async () => {
        const sampleRate = 48_000;
        const input = captureOfflineRenderInput(
            { startBeat: 4, durationBeats: 4, sampleRate },
            { project: makeProject(true) }
        );
        const plan = resolveOfflineMixPlan(input, undefined, { printsCompensationHead: true });

        expect(plan.compensationHeadFrameCount).toBe(0);

        const { context, delays } = makeFakeOfflineContext(sampleRate);
        const master = makeNode('master');
        const backend = createWebAudioOfflineBackend({
            context: context as unknown as OfflineAudioContext,
            masterNode: master as unknown as AudioNode,
            deviceLatencyMs: input.scheduling.latency.deviceLatencyMs,
            getOutputRouteDelaySeconds: (trackId) =>
                getOutputRouteDelaySeconds(trackId, sampleRate, { input: input.scheduling.latency }),
            getSendRouteDelaySeconds: (sourceTrackId, busId) =>
                getSendRouteDelaySeconds(sourceTrackId, busId, sampleRate, { input: input.scheduling.latency }),
        });

        try {
            await buildOfflineWebAudioGraph({
                input,
                plan,
                offlineCtx: context as unknown as OfflineAudioContext,
                backend,
                masterNode: master as unknown as AudioNode,
            });

            expect(backend.getOutputDelayNode('track-l')).toBeUndefined();
            expect(backend.getOutputDelayNode('track-r')).toBeUndefined();
            expect(backend.getOutputDelayNode('bus-b')).toBeUndefined();
            expect(delays).toHaveLength(0);
            expect(context.createDelay).not.toHaveBeenCalled();
        } finally {
            backend.dispose();
        }
    });
});
