import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAudioDeviceRuntimeSink,
    configureOfflineDeviceParameterLaw,
    configureOfflineMidiEventProjection,
    configureOfflinePpqEndpointProjection,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    externalPluginParameterStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { projectStore } from '#/modules/Project/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { type Device, type Track } from '../../../models/Track';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { bounceToNewTrack } from '../bounceToNewTrack';
import { activeFreezeTasks, freezeTrack } from '../freezeTrack';
import { writeBounceTracks } from '../writeBounceTracks';

const mocks = vi.hoisted(() => ({
    cacheAudioBuffer: vi.fn<(input: { buffer: AudioBuffer; bufferId: string }) => string>(),
}));

vi.mock('../../../repositories/track/updateTrack', () => ({ updateTrack: vi.fn() }));
vi.mock('../digestFreezePrintInput', () => ({ digestFreezePrintInput: vi.fn(() => 'mock-hash') }));
vi.mock('../captureBounceTrackSource', () => ({
    captureBounceTrackSource: vi.fn((input: { trackId?: string }) => {
        const track = trackStore.value?.tracks.find((candidate) => candidate.id === input.trackId);
        return {
            track: track ?? hostedToneTrack(),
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

type WireCommand = Record<string, unknown> & { kind: string };

/** Small enough to exercise the sectioned pull across several replies. */
const SECTION_REPLY_FRAMES = 4096;
/** The partial first data section the render must carry into the next reply. */
const PARTIAL_SECTION_REPLY_FRAMES = 7;
const HOSTED_TONE_SAMPLE = 0.25;

type SectionedRender = {
    remainingFrames: number;
    emptyHeadSections: number;
    firstDataSection: boolean;
};

const bridgeState = {
    wireCommands: [] as WireCommand[],
    renderSampleRates: [] as number[],
    renderFrames: [] as number[],
    printsCompensationHead: [] as boolean[],
    sectionedRenders: new Map<string, SectionedRender>(),
    emptyHeadPulls: 0,
    dataSectionPulls: 0,
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isWireCommand(value: unknown): value is WireCommand {
    return isRecord(value) && typeof value.kind === 'string';
}

function lifecycleReceipt(request: unknown): Record<string, unknown> {
    if (!isRecord(request)) {
        return {};
    }
    if (request.action === 'open') {
        return { owner: 'native-owner-1' };
    }
    if (request.action === 'prepare') {
        return { lease: 'native-lease-1', missing: [] };
    }
    if (request.action === 'retire') {
        return { complete: true, remainingReaders: 0, pendingFence: false };
    }
    return {};
}

function handleInvoke(command: string, positional: unknown[]): Promise<unknown> {
    if (command === 'map_graph_batch') {
        const batch = positional[1];
        if (isRecord(batch) && Array.isArray(batch.commands)) {
            bridgeState.wireCommands.push(...batch.commands.filter(isWireCommand));
        }
        return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
    }
    if (command === 'timeline_sample_lifecycle') {
        return Promise.resolve(lifecycleReceipt(positional[0]));
    }
    if (command === 'begin_graph_offline') {
        const frames = typeof positional[1] === 'number' ? positional[1] : 0;
        const sampleRate = typeof positional[2] === 'number' ? positional[2] : 0;
        const renderId = typeof positional[3] === 'string' ? positional[3] : '';
        const printsCompensationHead = positional[4] === true;
        bridgeState.renderSampleRates.push(sampleRate);
        bridgeState.renderFrames.push(frames);
        bridgeState.printsCompensationHead.push(printsCompensationHead);
        bridgeState.sectionedRenders.set(renderId, {
            remainingFrames: frames,
            emptyHeadSections: printsCompensationHead ? 1 : 0,
            firstDataSection: true,
        });
        return Promise.resolve({ frames });
    }
    if (command === 'cancel_graph_offline') {
        bridgeState.sectionedRenders.delete(typeof positional[0] === 'string' ? positional[0] : '');
        return Promise.resolve({});
    }
    return Promise.resolve({});
}

function handleBinaryResponse(command: string, positional: unknown[]): Promise<Uint8Array> {
    if (command === 'next_graph_offline_section') {
        const renderId = typeof positional[0] === 'string' ? positional[0] : '';
        const session = bridgeState.sectionedRenders.get(renderId);
        if (session === undefined) {
            return Promise.reject(new Error(`no sectioned offline render for ${renderId}`));
        }
        if (session.emptyHeadSections > 0) {
            session.emptyHeadSections -= 1;
            bridgeState.emptyHeadPulls += 1;
            return Promise.resolve(new Uint8Array(0));
        }
        if (session.remainingFrames <= 0) {
            bridgeState.sectionedRenders.delete(renderId);
            return Promise.reject(new Error(`sectioned offline render ${renderId} was already complete`));
        }
        const replyLimit = session.firstDataSection ? PARTIAL_SECTION_REPLY_FRAMES : SECTION_REPLY_FRAMES;
        const frames = Math.min(replyLimit, session.remainingFrames);
        session.firstDataSection = false;
        session.remainingFrames -= frames;
        if (session.remainingFrames === 0) {
            bridgeState.sectionedRenders.delete(renderId);
        }
        bridgeState.dataSectionPulls += 1;
        const interleaved = new Float32Array(frames * 2).fill(HOSTED_TONE_SAMPLE);
        return Promise.resolve(new Uint8Array(interleaved.buffer));
    }
    if (command !== 'render_graph_offline') {
        return Promise.reject(new Error(`nativeHostedFreezeBounce does not model binary command ${command}`));
    }
    const frames = typeof positional[1] === 'number' ? positional[1] : 0;
    const sampleRate = typeof positional[2] === 'number' ? positional[2] : 0;
    bridgeState.renderSampleRates.push(sampleRate);
    bridgeState.renderFrames.push(frames);
    const interleaved = new Float32Array(frames * 2).fill(HOSTED_TONE_SAMPLE);
    return Promise.resolve(new Uint8Array(interleaved.buffer));
}

function installDesktopBridge(): void {
    Object.defineProperty(window, 'sourdaw', {
        configurable: true,
        writable: true,
        value: {
            invoke: (command: string, positional: unknown[]) => handleInvoke(command, positional),
            invokeBinary: () => Promise.resolve({}),
            invokeBinaryResponse: (command: string, positional: unknown[]) => handleBinaryResponse(command, positional),
            listen: () => () => {},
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

    copyToChannel(source: Float32Array, channel: number, startInChannel = 0): void {
        this.getChannelData(channel).set(source, startInChannel);
    }
}

function cachedNativeBuffer(): AudioBuffer {
    const [cacheCall] = mocks.cacheAudioBuffer.mock.calls;
    if (cacheCall === undefined) {
        throw new Error('the hosted render cached no audio buffer');
    }
    return cacheCall[0].buffer;
}

function expectCachedNativeTone(): void {
    const buffer = cachedNativeBuffer();
    expect(buffer.length).toBeGreaterThan(0);
    expect(buffer.numberOfChannels).toBe(2);
    expect(buffer.getChannelData(0).some((sample) => Math.abs(sample) > 0)).toBe(true);
}

function seedHostedPluginStores(): void {
    externalPluginParameterStore.set({
        ...defaultExternalPluginParameterState,
        byInstanceId: {
            'instance-1': {
                engineAttached: true,
                parameters: [
                    {
                        id: 7,
                        name: 'Level',
                        value: 0.5,
                        defaultValue: 0,
                        minValue: 0,
                        maxValue: 1,
                        unit: '',
                        isAutomatable: true,
                        displayText: null,
                        stepCount: 0,
                        isList: false,
                        isReadOnly: false,
                    },
                ],
            },
        },
    });
    pluginScanStore.set({
        ...defaultPluginScanState,
        scannedPlugins: [
            {
                id: 'clap-tone',
                descriptor_id: 'com.sourdaw.tone',
                name: 'Sourdaw Harness Tone',
                vendor: 'Sourdaw',
                format: 'clap',
                category: 'effect',
                path: '/plugins/tone.clap',
                version: '1.0',
                num_inputs: 2,
                num_outputs: 2,
                num_parameters: 1,
                has_custom_ui: false,
            },
        ],
    });
}

function configureOfflineProjections(): void {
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
    configureOfflineMidiEventProjection({
        createProjector: () => (input) => input.events,
        selectProbability: () => true,
        createChordPitchProjector: () => (input) => input.pitch,
        evaluateAutomationValue: () => 0,
    });
    configureOfflineDeviceParameterLaw({
        isAutomatable: () => true,
        clampValue: ({ value }) => value,
        quantiseValue: ({ value }) => value,
        acceptsExternalPluginParameter: () => true,
        clampExternalPluginValue: ({ value }) => value,
        captureExternalPluginLaw: () => ({
            acceptsExternalPluginParameter: () => true,
            clampExternalPluginValue: ({ value }) => value,
        }),
    });
}

function configureTrackWrites(): void {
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
}

describe('Freeze and Bounce with a native-only hosted effect (#9692)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        bridgeState.wireCommands.length = 0;
        bridgeState.renderSampleRates.length = 0;
        bridgeState.renderFrames.length = 0;
        bridgeState.printsCompensationHead.length = 0;
        bridgeState.sectionedRenders.clear();
        bridgeState.emptyHeadPulls = 0;
        bridgeState.dataSectionPulls = 0;
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        installDesktopBridge();
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflineProjections();
        trackStore.set({ tracks: [hostedToneTrack()], selectedTrackId: null });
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
        seedHostedPluginStores();
        mocks.cacheAudioBuffer.mockImplementation((input) => input.bufferId);
        configureTrackWrites();
        activeFreezeTasks.clear();
    });

    afterEach(() => {
        Reflect.deleteProperty(window, 'sourdaw');
        vi.unstubAllGlobals();
        trackStore.set({ tracks: [], selectedTrackId: null });
        automationStore.set({ lanes: [] });
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        pluginScanStore.set(defaultPluginScanState);
        activeFreezeTasks.clear();
    });

    it('freezes the track through native render without the native-only refusal', async () => {
        expect(projectStore.value).not.toBeNull();

        const didFreeze = await freezeTrack('track-1');

        expect(
            didFreeze,
            JSON.stringify({
                notify: vi.mocked(notifyUser).mock.calls,
                renderSampleRates: bridgeState.renderSampleRates,
                freezeState: trackStore.value?.tracks[0]?.freezeState,
                wireCount: bridgeState.wireCommands.length,
            })
        ).toBe(true);
        expect(bridgeState.renderSampleRates).toHaveLength(1);
        expect(bridgeState.renderFrames[0]).toBeGreaterThan(0);
        expect(bridgeState.printsCompensationHead).toEqual([true]);
        expect(bridgeState.emptyHeadPulls).toBe(1);
        expect(bridgeState.dataSectionPulls).toBeGreaterThan(1);
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledTimes(1);
        expectCachedNativeTone();
        const frozen = trackStore.value?.tracks.find((item) => item.id === 'track-1');
        expect(frozen?.freezeState.status).toBe('frozen');
        expect(notifyUser).not.toHaveBeenCalledWith(
            expect.stringContaining('which only the native engine can render'),
            'error'
        );
        const deviceWrites = bridgeState.wireCommands.filter((command) => command.kind === 'write-device-parameter');
        expect(deviceWrites.length).toBeGreaterThanOrEqual(2);
    });

    it('bounces the track to a new track carrying native audio without the native-only refusal', async () => {
        let publishBounce: (() => void) | undefined;
        const didBounce = await bounceToNewTrack('track-1', {
            deferUndoEntry: (publish) => {
                publishBounce = publish;
            },
        });

        expect(
            didBounce,
            JSON.stringify({
                notify: vi.mocked(notifyUser).mock.calls,
                renderSampleRates: bridgeState.renderSampleRates,
                wireCount: bridgeState.wireCommands.length,
            })
        ).toBe(true);
        expect(bridgeState.renderSampleRates).toHaveLength(1);
        expect(bridgeState.printsCompensationHead).toEqual([true]);
        expect(bridgeState.emptyHeadPulls).toBe(1);
        expect(bridgeState.dataSectionPulls).toBeGreaterThan(1);
        expect(writeBounceTracks).toHaveBeenCalledTimes(1);
        const bouncedClipArg = vi.mocked(writeBounceTracks).mock.calls[0]?.[0].bouncedClip;
        expect(bouncedClipArg?.type).toBe('audio');
        expect(bouncedClipArg?.audioBufferId).toBeTruthy();
        expect(publishBounce).toBeDefined();
        publishBounce?.();
        expect(mocks.cacheAudioBuffer).toHaveBeenCalledTimes(1);
        expectCachedNativeTone();
        expect(notifyUser).not.toHaveBeenCalledWith(
            expect.stringContaining('which only the native engine can render'),
            expect.anything()
        );
    });
});
