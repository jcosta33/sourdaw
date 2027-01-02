import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track } from '#/modules/Arrangement/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { registeredParameterChase } from '../../../ports/registeredParameterChase';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import {
    type MapGraphBatchInput,
    type NativeGraphTransport,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { audioBufferCache } from '../../../stores/audioBufferCache';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
import { renderTrackSubgraphOffline } from '../renderTrackSubgraphOffline';

const SAMPLE_RATE = 48_000;

const mocks = vi.hoisted(() => ({
    probeNativeGraphTransport: vi.fn(),
    readNativeOfflineHostedRuntime: vi.fn(),
    buildDeviceChain: vi.fn(),
}));

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: mocks.probeNativeGraphTransport,
}));

vi.mock('../readNativeOfflineHostedRuntime', () => ({
    readNativeOfflineHostedRuntime: mocks.readNativeOfflineHostedRuntime,
}));

vi.mock('../../buildDeviceChain', () => ({
    buildDeviceChain: mocks.buildDeviceChain,
}));

vi.mock('../../engineAccess/getAudioContext', () => ({
    getAudioContext: () => ({ sampleRate: SAMPLE_RATE }),
}));

class TestAudioBuffer implements AudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor(options: { length: number; numberOfChannels?: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels ?? 1;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        return this.channels[channel]!;
    }

    copyFromChannel(destination: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
        destination.set(this.getChannelData(channelNumber).subarray(bufferOffset, bufferOffset + destination.length));
    }

    copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
        this.getChannelData(channelNumber).set(source, bufferOffset);
    }
}

function makeTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-1',
        name: 'Audio 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function createTransport(renderGraphOffline: NativeGraphTransport['renderGraphOffline']): NativeGraphTransport {
    let sectionBytes: Uint8Array = new Uint8Array(0);
    let sectionOffset = 0;
    const sectionFrames = 4_096;
    return withNativeTimelineMaterialTransport({
        registerTimelineSample: () => Promise.resolve({ frames: 0 }),
        beginLevainBank: () => Promise.reject(new Error('no levain bank')),
        registerLevainSample: () => Promise.reject(new Error('no levain sample')),
        commitLevainBank: () => Promise.reject(new Error('no levain commit')),
        releaseLevainBank: () => Promise.reject(new Error('no levain release')),
        renderGraphOffline,
        beginGraphOffline: async (input) => {
            sectionBytes = await renderGraphOffline(input);
            sectionOffset = 0;
            return { frames: input.frames };
        },
        nextGraphOfflineSection: async () => {
            const count = Math.min(sectionFrames, sectionBytes.byteLength / 8 - sectionOffset);
            const chunk = sectionBytes.slice(sectionOffset * 8, (sectionOffset + count) * 8);
            sectionOffset += count;
            return chunk;
        },
        applyGraphCommands: () => Promise.reject(new Error('offline must not start live engine')),
        mapGraphBatch: (_input: MapGraphBatchInput) =>
            Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] }),
    });
}

describe('renderNativeSubgraphOffline latency projection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('AudioBuffer', TestAudioBuffer);
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        registeredParameterChase.fill(() => []);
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
        mocks.readNativeOfflineHostedRuntime.mockReturnValue({
            loadedInstanceIds: new Set<string>(),
            onDesktopRuntime: true,
            pluginKind: () => null,
        });
        mocks.buildDeviceChain.mockRejectedValue(new Error('Should stay on native offline path'));
    });

    afterEach(() => {
        audioBufferCache.remove('clip-buf');
        vi.unstubAllGlobals();
    });

    it('does not over-crop 6 ms from head when keepLive drops latent builtin-compressor', async () => {
        const source = new AudioBuffer({ length: SAMPLE_RATE * 2, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
        source.getChannelData(0)[0] = 0.75;
        source.getChannelData(1)[0] = 0.75;
        audioBufferCache.set('clip-buf', source);

        const renderGraphOffline = vi.fn<NativeGraphTransport['renderGraphOffline']>((input) => {
            const interleaved = new Float32Array(input.frames * 2);
            interleaved[0] = 0.75;
            interleaved[1] = 0.75;
            return Promise.resolve(new Uint8Array(interleaved.buffer));
        });
        const transport = createTransport(renderGraphOffline);
        mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport });

        const track = makeTrack({
            devices: [
                {
                    id: 'comp-1',
                    name: 'Compressor',
                    type: 'builtin-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
            clips: [
                {
                    id: 'clip-1',
                    trackId: 'track-1',
                    name: 'Clip 1',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    audioBufferId: 'clip-buf',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#ffffff',
                    locked: false,
                    muted: false,
                },
            ],
        });

        const rendered = await renderTrackSubgraphOffline({
            targetTrackId: track.id,
            renderTracks: [track],
            startBeat: 0,
            endBeat: 4,
            includeInserts: false,
            includeSends: false,
            targetMixer: 'keepLive',
            cropPrintedLatency: true,
        });

        expect(rendered).not.toBeNull();
        expect(renderGraphOffline).toHaveBeenCalledTimes(1);
        expect(renderGraphOffline.mock.calls[0]?.[0]).toMatchObject({ frames: SAMPLE_RATE * 2 });
        expect(rendered!.length).toBe(SAMPLE_RATE * 2);
        expect(rendered!.getChannelData(0)[0]).toBe(0.75);
        expect(rendered!.getChannelData(1)[0]).toBe(0.75);
    });
});
