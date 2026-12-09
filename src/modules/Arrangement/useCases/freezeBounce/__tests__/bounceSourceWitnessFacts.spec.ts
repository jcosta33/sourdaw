import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { type captureOfflineRenderRuntimeInput } from '#/modules/AudioEngine/useCases';
import { defaultTransportState } from '#/modules/Transport/stores';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { type Track } from '../../../models/Track';
import { createTrack } from '../../createTrack';
import { captureBounceSourceWitnessFacts } from '../bounceSourceWitnessFacts';

type RuntimeSource = ReturnType<typeof captureOfflineRenderRuntimeInput>;
type ExternalPluginParametersState = NonNullable<RuntimeSource['externalPluginParameters']>;

const mockState = vi.hoisted(
    (): {
        sampleRate: number;
        scheduleGrainMs: number;
        deviceLatencyMs: Map<string, number>;
        calibrationByDevice: Map<string, Readonly<Record<string, number>> | null>;
        loadedExternalInstanceIds: Set<string>;
        externalPluginParameters: ExternalPluginParametersState;
        runtimeInputTracksCalls: Array<readonly Track[]>;
    } => ({
        sampleRate: 48000,
        scheduleGrainMs: 10,
        deviceLatencyMs: new Map<string, number>(),
        calibrationByDevice: new Map<string, Readonly<Record<string, number>> | null>(),
        loadedExternalInstanceIds: new Set<string>(),
        externalPluginParameters: { byInstanceId: {} },
        runtimeInputTracksCalls: [],
    })
);

vi.mock('#/modules/AudioEngine/useCases', async (original) => {
    const actual = await original<typeof import('#/modules/AudioEngine/useCases')>();
    const { createMockAudioContext } = await import('#/helpers/__tests__/audioContext.mock');
    return {
        ...actual,
        getAudioContext: () => {
            const context = createMockAudioContext();
            context.sampleRate = mockState.sampleRate;
            return context;
        },
        captureOfflineRenderProjectSource: () => ({
            tracks: null,
            midi: null,
            transport: { ...defaultTransportState, scheduleGrainMs: mockState.scheduleGrainMs },
            tempoMap: null,
            timeSignatureMap: null,
            automationLanes: [],
            takeLanes: null,
            gainEnvelopes: {},
            sidechainRoutes: [],
            vcaGroups: [],
            grooveTemplates: null,
            chordTrack: null,
            yeastProcessorsByDevice: {},
        }),
        captureOfflineRenderRuntimeInput: (tracks: readonly Track[]): RuntimeSource => {
            mockState.runtimeInputTracksCalls.push(tracks);
            return {
                buffers: audioBufferCache,
                deviceLatencyMs: new Map(mockState.deviceLatencyMs),
                calibrationByDevice: new Map(mockState.calibrationByDevice),
                loadedExternalInstanceIds: new Set(mockState.loadedExternalInstanceIds),
                externalPluginParameters: structuredClone(mockState.externalPluginParameters),
                soloMode: 'sip',
            };
        },
    };
});

function fakeBuffer(): AudioBuffer {
    return MockAudioBuffer.create(2, 128, 48000);
}

function makeFixtureTracks(options: { frozenBufferId?: string } = {}): {
    tracks: Track[];
    renderTracks: Track[];
    sourceTracks: Track[];
} {
    const peerTrack: Track = {
        ...createTrack({ id: 'peer', name: 'Peer', kind: 'audio' }),
        devices: [{ id: 'dev-peer', name: 'Peer Device', type: 'eq', bypassed: false, parameterValues: {} }],
    };
    let freezeState: Track['freezeState'] = { status: 'unfrozen' };
    if (options.frozenBufferId) {
        freezeState = { status: 'frozen', frozenBufferId: options.frozenBufferId };
    }
    const renderTrack: Track = {
        ...createTrack({ id: 'track-1', name: 'Source', kind: 'audio' }),
        clips: [
            ClipDummy.create({
                id: 'clip-1',
                trackId: 'track-1',
                startBeat: 0,
                endBeat: 4,
                audioBufferId: 'clip-buf-1',
            }),
        ],
        devices: [{ id: 'dev-render', name: 'Render Device', type: 'eq', bypassed: false, parameterValues: {} }],
        freezeState,
    };
    return {
        tracks: [peerTrack, renderTrack],
        renderTracks: [renderTrack],
        sourceTracks: [renderTrack],
    };
}

describe('captureBounceSourceWitnessFacts', () => {
    let buffersById: Map<string, AudioBuffer>;
    let publicationById: Map<string, number>;

    beforeEach(() => {
        mockState.sampleRate = 48000;
        mockState.scheduleGrainMs = 10;
        mockState.runtimeInputTracksCalls = [];
        mockState.deviceLatencyMs = new Map([['dev-render', 12]]);
        mockState.calibrationByDevice = new Map([
            ['dev-render', { gain: 1 }],
            ['dev-peer', { gain: 0.5 }],
        ]);
        mockState.loadedExternalInstanceIds = new Set(['ext-a', 'ext-b']);
        mockState.externalPluginParameters = {
            byInstanceId: {
                'ext-a': {
                    engineAttached: true,
                    parameters: [
                        {
                            id: 1,
                            name: 'Cutoff',
                            value: 0.5,
                            defaultValue: 0.5,
                            minValue: 0,
                            maxValue: 1,
                            unit: '',
                            isAutomatable: true,
                            displayText: '0.5',
                            stepCount: 0,
                            isList: false,
                            isReadOnly: false,
                        },
                    ],
                },
            },
        };

        buffersById = new Map([
            ['clip-buf-1', fakeBuffer()],
            ['buf-frozen', fakeBuffer()],
        ]);
        publicationById = new Map([
            ['clip-buf-1', 1],
            ['buf-frozen', 1],
        ]);
        vi.spyOn(audioBufferCache, 'get').mockImplementation((id) => buffersById.get(id));
        vi.spyOn(audioBufferCache, 'readRuntimeMaterialPublication').mockImplementation((id, buffer) =>
            buffersById.get(id) === buffer ? publicationById.get(id) : undefined
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('returns true when all captured runtime and material facts remain unchanged', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        expect(witness.runtimeMatches(tracks)).toBe(true);
    });

    it('detects AudioContext sampleRate drift after capture', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        mockState.sampleRate = 44100;
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects scheduleGrainMs drift after capture', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        mockState.scheduleGrainMs = 25;
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects deviceLatencyMs drift while tracks and devices remain unchanged', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        mockState.deviceLatencyMs = new Map([['dev-render', 24]]);
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('tracks calibration changes on renderTracks devices while ignoring unrelated peer devices', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        mockState.calibrationByDevice.set('dev-peer', { gain: 0.9 });
        expect(witness.runtimeMatches(tracks)).toBe(true);

        mockState.calibrationByDevice.set('dev-render', { gain: 0.25 });
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects loadedExternalInstanceIds changes while staying order-independent', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        mockState.loadedExternalInstanceIds = new Set(['ext-b', 'ext-a']);
        expect(witness.runtimeMatches(tracks)).toBe(true);

        mockState.loadedExternalInstanceIds = new Set(['ext-a', 'ext-c']);
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects externalPluginParameters changes after capture', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        const existing = mockState.externalPluginParameters.byInstanceId['ext-a']!;
        mockState.externalPluginParameters = {
            byInstanceId: {
                'ext-a': {
                    ...existing,
                    parameters: existing.parameters.map((param) => ({ ...param, value: 0.85 })),
                },
            },
        };
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects readRuntimeMaterialPublication changes on the same AudioBuffer reference', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        publicationById.set('clip-buf-1', 2);
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects a clip buffer absent at capture becoming populated afterward', () => {
        buffersById.delete('clip-buf-1');
        publicationById.delete('clip-buf-1');
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        expect(witness.runtimeMatches(tracks)).toBe(true);

        buffersById.set('clip-buf-1', fakeBuffer());
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects replacement or eviction of a buffer whose runtime publication is undefined', () => {
        publicationById.delete('clip-buf-1');
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        expect(witness.runtimeMatches(tracks)).toBe(true);

        buffersById.set('clip-buf-1', fakeBuffer());
        expect(witness.runtimeMatches(tracks)).toBe(false);

        buffersById.delete('clip-buf-1');
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('detects undefined to defined runtime publication transition on the same AudioBuffer reference', () => {
        publicationById.delete('clip-buf-1');
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        expect(witness.runtimeMatches(tracks)).toBe(true);

        publicationById.set('clip-buf-1', 1);
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('forwards the tracks argument passed to runtimeMatches into captureOfflineRenderRuntimeInput', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        const updatedTracks = [...tracks];
        mockState.runtimeInputTracksCalls = [];
        expect(witness.runtimeMatches(updatedTracks)).toBe(true);
        expect(mockState.runtimeInputTracksCalls).toHaveLength(1);
        expect(mockState.runtimeInputTracksCalls[0]).toBe(updatedTracks);
        expect(mockState.runtimeInputTracksCalls[0]).not.toBe(tracks);
    });

    it('tracks frozenBufferId replacement and publication changes on frozen source tracks', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks({ frozenBufferId: 'buf-frozen' });
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: null,
        });

        expect(witness.runtimeMatches(tracks)).toBe(true);

        publicationById.set('buf-frozen', 2);
        expect(witness.runtimeMatches(tracks)).toBe(false);

        publicationById.set('buf-frozen', 1);
        expect(witness.runtimeMatches(tracks)).toBe(true);

        buffersById.set('buf-frozen', fakeBuffer());
        expect(witness.runtimeMatches(tracks)).toBe(false);
    });

    it('collects take-lane clipIds for sourceTracks only and excludes unrelated tracks', () => {
        const { tracks, renderTracks, sourceTracks } = makeFixtureTracks();
        const witness = captureBounceSourceWitnessFacts({
            tracks,
            renderTracks,
            sourceTracks,
            takeLanes: {
                lanes: [
                    {
                        id: 'lane-source',
                        trackId: 'track-1',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'take-1',
                                clipId: 'take-clip-in-source',
                                name: 'Take 1',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                    },
                    {
                        id: 'lane-peer',
                        trackId: 'peer',
                        activeCompRegions: [],
                        takes: [
                            {
                                id: 'take-2',
                                clipId: 'take-clip-unrelated',
                                name: 'Peer Take',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                    },
                ],
            },
        });

        expect(witness.clipIds.has('clip-1')).toBe(true);
        expect(witness.clipIds.has('take-clip-in-source')).toBe(true);
        expect(witness.clipIds.has('take-clip-unrelated')).toBe(false);
    });
});
