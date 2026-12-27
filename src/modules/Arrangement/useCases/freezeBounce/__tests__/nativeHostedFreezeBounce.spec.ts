import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { configureAudioDeviceRuntimeSink } from '../../../../AudioEngine/useCases/configureAudioDeviceRuntimeSink';
import { configureOfflinePpqEndpointProjection } from '../../../../AudioEngine/useCases/configureOfflinePpqEndpointProjection';
import { configureOfflineMidiEventProjection } from '../../../../AudioEngine/useCases/configureOfflineMidiEventProjection';
import { offlineRenderCapturePorts } from '../../../../AudioEngine/useCases/offlineRender/offlineRenderCapturePorts';
import { offlineDeviceParameterLawState } from '../../../../AudioEngine/repositories/offlineScheduler/offlineDeviceParameterLawState';
import {
    type MapGraphBatchInput,
    type NativeGraphTransport,
} from '../../../../AudioEngine/repositories/nativeGraph/nativeGraphTransport';
import { withNativeTimelineMaterialTransport } from '../../../../AudioEngine/repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import { type NativeGraphWireCommand } from '../../../../AudioEngine/repositories/nativeGraph/serializeAudioGraphCommand';
import { projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { activeFreezeTasks, freezeTrack } from '../freezeTrack';
import { bounceToNewTrack } from '../bounceToNewTrack';
import { writeBounceTracks } from '../writeBounceTracks';

const SAMPLE_RATE = 44_100;

const mocks = vi.hoisted(() => ({
    cacheAudioBuffer: vi.fn<(input: { buffer: AudioBuffer; bufferId: string }) => string>(),
    probeNativeGraphTransport: vi.fn(),
    readNativeOfflineHostedRuntime: vi.fn(),
    gateReasons: [] as string[],
    renderGraphOffline: vi.fn((input: { frames: number }) => {
        const interleaved = new Float32Array(input.frames * 2).fill(0.25);
        return Promise.resolve(new Uint8Array(interleaved.buffer));
    }),
    wireCommands: [] as NativeGraphWireCommand[],
}));

vi.mock('../../../repositories/track/updateTrack', () => ({ updateTrack: vi.fn() }));
vi.mock('../digestFreezePrintInput', () => ({ digestFreezePrintInput: vi.fn(() => 'mock-hash') }));
vi.mock('../captureBounceTrackSource', () => ({
    captureBounceTrackSource: vi.fn((input: { trackId: string }) => {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === input.trackId);
        return {
            track,
            isCurrentProject: () => true,
            matches: () => true,
            commitValidation: () => undefined,
        };
    }),
}));
vi.mock('../writeBounceTracks', () => ({
    writeBounceTracks: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeAppAction: vi.fn(async () => undefined),
    pushUndoEntry: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    refreshExternalPluginTails: vi.fn(async () => undefined),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    cacheAudioBuffer: mocks.cacheAudioBuffer,
}));
vi.mock('../../../../AudioEngine/useCases/engineAccess/getAudioContext', () => ({
    getAudioContext: () => ({ sampleRate: SAMPLE_RATE }),
}));
vi.mock('../../../../AudioEngine/useCases/offlineRender/createOfflineTrackStrip', () => ({
    createOfflineTrackStrip: async (_ctx: unknown, track: { name: string; devices: Device[] }) => {
        const hosted = track.devices.find((device) => device.type === 'external-plugin');
        if (hosted) {
            throw new Error(
                `Track "${track.name}" hosts the plugin "${hosted.name}" (${hosted.type}), ` +
                    'which only the native engine can render, so this render cannot include it. ' +
                    'Bypass or remove the plugin to render without it.'
            );
        }
        throw new Error('unexpected Web Audio strip in native hosted freeze/bounce spec');
    },
}));
vi.mock('../../../../AudioEngine/repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: mocks.probeNativeGraphTransport,
}));
vi.mock('../../../../AudioEngine/useCases/offlineRender/readNativeOfflineHostedRuntime', () => ({
    readNativeOfflineHostedRuntime: mocks.readNativeOfflineHostedRuntime,
}));
vi.mock('../../../../AudioEngine/useCases/offlineRender/selectOfflineRenderEngine', async (importOriginal) => {
    const actual =
        await importOriginal<
            typeof import('../../../../AudioEngine/useCases/offlineRender/selectOfflineRenderEngine')
        >();
    return {
        ...actual,
        selectOfflineRenderEngine: async (input: Parameters<typeof actual.selectOfflineRenderEngine>[0]) => {
            const selection = await actual.selectOfflineRenderEngine(input);
            if (selection.engine === 'web-audio/offline') {
                mocks.gateReasons.push(selection.reason);
            }
            return selection;
        },
    };
});

function createTransport(): NativeGraphTransport {
    return withNativeTimelineMaterialTransport({
        registerTimelineSample: () => Promise.resolve({ frames: 0 }),
        beginLevainBank: () => Promise.reject(new Error('no levain bank')),
        registerLevainSample: () => Promise.reject(new Error('no levain sample')),
        commitLevainBank: () => Promise.reject(new Error('no levain commit')),
        releaseLevainBank: () => Promise.reject(new Error('no levain release')),
        renderGraphOffline: mocks.renderGraphOffline,
        applyGraphCommands: () => Promise.reject(new Error('offline must not start live engine')),
        mapGraphBatch: (input: MapGraphBatchInput) => {
            mocks.wireCommands.push(...input.batch.commands);
            return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
        },
    });
}

function hostedToneTrack(): Track {
    const hosted: Device = {
        id: 'plugin-1',
        name: 'Sourdaw Harness Tone',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'clap-tone',
        externalInstanceId: 'instance-1',
    };
    return TrackDummy.create({
        id: 'track-1',
        name: 'Tone Track',
        kind: 'audio',
        gain: 0.8,
        pan: 0,
        outputId: 'master',
        automationMode: 'read',
        devices: [hosted],
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Tone Region',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            },
        ],
    });
}

class StubAudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array[];

    constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array {
        const data = this.channels[channel];
        if (!data) {
            throw new Error(`StubAudioBuffer has no channel ${String(channel)}`);
        }
        return data;
    }

    copyToChannel(source: Float32Array, channel: number): void {
        this.getChannelData(channel).set(source);
    }
}

describe('Freeze and Bounce with a native-only hosted effect (#9692)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.gateReasons.length = 0;
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflinePpqEndpointProjection({
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            project: ({ startPpq, endPpq, defaultTempo, sampleRate }) => {
                const startSamples = Math.round((startPpq / defaultTempo) * 60 * sampleRate);
                const endSamples = Math.round((endPpq / defaultTempo) * 60 * sampleRate);
                return {
                    startSamples,
                    endSamples,
                    durationSamples: endSamples - startSamples,
                    startSeconds: startSamples / sampleRate,
                    endSeconds: endSamples / sampleRate,
                    durationSeconds: (endSamples - startSamples) / sampleRate,
                };
            },
        });
        mocks.wireCommands.length = 0;
        const track = hostedToneTrack();
        trackStore.set({ tracks: [track], selectedTrackId: null });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-level',
                    trackId: 'track-1',
                    parameterId: 'plugin-1:7',
                    parameterName: 'Level',
                    points: [
                        { beat: 0, value: 0.2, curve: 'step', tension: 0 },
                        { beat: 2, value: 0.8, curve: 'step', tension: 0 },
                    ],
                    enabled: true,
                    visible: true,
                    collapsed: false,
                    objects: [],
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });
        offlineDeviceParameterLawState.quantiseValue = ({ value }) => value;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = () => true;
        offlineDeviceParameterLawState.clampExternalPluginValue = ({ value }) => value;
        offlineRenderCapturePorts.captureExternalPluginLaw = () => ({
            acceptsExternalPluginParameter: () => true,
            clampExternalPluginValue: ({ value }) => value,
        });
        mocks.readNativeOfflineHostedRuntime.mockReturnValue({
            loadedInstanceIds: new Set(['instance-1']),
            onDesktopRuntime: true,
            pluginKind: () => 'effect',
        });
        mocks.probeNativeGraphTransport.mockResolvedValue({ available: true, transport: createTransport() });
        mocks.cacheAudioBuffer.mockImplementation((input) => input.bufferId);
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });
        vi.mocked(updateTrack).mockImplementation((trackId, updater) => {
            const state = trackStore.value;
            if (state) {
                trackStore.set({
                    ...state,
                    tracks: state.tracks.map((item) => (item.id === trackId ? updater(item) : item)),
                });
            }
        });
        vi.mocked(writeBounceTracks).mockImplementation((input) => {
            const bouncedTrack = { ...input.targetTrack, id: 'bounced-track-1' };
            return {
                tracksAfter: [...input.freshState.tracks, bouncedTrack],
                writtenTrack: bouncedTrack,
                insertedTrack: bouncedTrack,
                committedMixerAutomation: null,
                copiedMixerAutomation: null,
                replacedClipIds: [],
                retiredTakeLanes: [],
            };
        });
        activeFreezeTasks.clear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        automationStore.set({ lanes: [] });
        offlineDeviceParameterLawState.quantiseValue = null;
        offlineDeviceParameterLawState.acceptsExternalPluginParameter = null;
        offlineDeviceParameterLawState.clampExternalPluginValue = null;
        offlineRenderCapturePorts.captureExternalPluginLaw = null;
        activeFreezeTasks.clear();
    });

    it('freezes the track to a frozen buffer containing native audio without the native-only refusal', async () => {
        expect(projectStore.value).not.toBeNull();

        const didFreeze = await freezeTrack('track-1');

        expect(
            didFreeze,
            JSON.stringify({
                notify: vi.mocked(notifyUser).mock.calls,
                renderCalls: mocks.renderGraphOffline.mock.calls.length,
                probeCalls: mocks.probeNativeGraphTransport.mock.calls.length,
                freezeState: trackStore.value?.tracks[0]?.freezeState,
                wireCount: mocks.wireCommands.length,
                gateReasons: mocks.gateReasons,
            })
        ).toBe(true);
        expect(mocks.renderGraphOffline).toHaveBeenCalledTimes(1);
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledTimes(1);
        const frozen = trackStore.value?.tracks.find((item) => item.id === 'track-1');
        expect(frozen?.freezeState.status).toBe('frozen');
        expect(notifyUser).not.toHaveBeenCalledWith(
            expect.stringContaining('which only the native engine can render'),
            'error'
        );
        const deviceWrites = mocks.wireCommands.filter((command) => command.kind === 'write-device-parameter');
        expect(deviceWrites.length).toBeGreaterThanOrEqual(2);
    });

    it('bounces the track to a new track carrying native audio without the native-only refusal', async () => {
        const didBounce = await bounceToNewTrack('track-1', { deferUndoEntry: () => {} });

        expect(
            didBounce,
            JSON.stringify({
                notify: vi.mocked(notifyUser).mock.calls,
                renderCalls: mocks.renderGraphOffline.mock.calls.length,
                probeCalls: mocks.probeNativeGraphTransport.mock.calls.length,
                wireCount: mocks.wireCommands.length,
            })
        ).toBe(true);
        expect(mocks.renderGraphOffline).toHaveBeenCalledTimes(1);
        expect(writeBounceTracks).toHaveBeenCalledTimes(1);
        const bouncedClipArg = vi.mocked(writeBounceTracks).mock.calls[0]?.[0].bouncedClip;
        expect(bouncedClipArg?.type).toBe('audio');
        expect(bouncedClipArg?.audioBufferId).toBeTruthy();
        expect(notifyUser).not.toHaveBeenCalledWith(
            expect.stringContaining('which only the native engine can render'),
            expect.anything()
        );
    });
});
