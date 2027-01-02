import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createAppError } from '#/infra/errors/createAppError';
import { trackStore, type Device, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import {
    projectPpqEndpoints,
    restoreTimelineMapSnapshot,
    restoreTransportSnapshot,
} from '#/modules/Transport/useCases';
import { DEFAULT_PAN_LAW_DB } from '#/utils/audioLevelLaw';

import { registeredParameterChase } from '../../ports/registeredParameterChase';
import { configureAudioDeviceRuntimeSink } from '../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../configureOfflinePpqEndpointProjection';
import { exportStems } from '../exportStems';
import { clearAllReportedLatency } from '../latencyCompensation/compensation/externalLatencyRegistry';
import { reportLatency } from '../latencyCompensation/compensation/reportLatency';
import { acquireRenderLock } from '../offlineRender/acquireRenderLock';
import { captureOfflineRenderInput } from '../offlineRender/captureOfflineRenderInput';
import { cancelExport } from '../offlineRender/exportCancellation';
import { exportCancellationState } from '../offlineRender/exportCancellationState';
import { isExportActive } from '../offlineRender/isExportActive';
import { type OfflineRenderProjectSource } from '../offlineRender/OfflineRenderSource';

import type { BuildDeviceChainContext, BuildDeviceChainOutput } from '../buildDeviceChain';

const offlineRenderMocks = vi.hoisted(() => ({
    isFaustModule: vi.fn<(type: string) => boolean>(() => false),
    createFaustDevice: vi.fn(),
    getTrackStoreState: vi.fn<() => unknown>(() => null),
    getMidiStoreState: vi.fn<() => unknown>(() => null),
    getTransportStoreValue: vi.fn(() => null),
    getTempoMapState: vi.fn(() => null),
    getAutomationLanes: vi.fn(() => []),
    audioBufferCache: { get: vi.fn(() => undefined) },
    buildDeviceChain: vi.fn<
        (
            ctx: BaseAudioContext,
            devices: import('../../models/TrackViewTypes').Device[],
            inputNode: AudioNode,
            outputNode: AudioNode,
            context?: BuildDeviceChainContext
        ) => Promise<BuildDeviceChainOutput>
    >(() => Promise.resolve([])),
    resolveClipsWithComping: vi.fn(() => []),
    resolveDrumKit: vi.fn(() => null),
    scheduleTrackAutomation: vi.fn(),
    scheduleNoteOffline: vi.fn(),
    getSynthParamsFromDevices: vi.fn(() => null),
    scheduleKitNote: vi.fn(),
    getDrumKitDefByIndex: vi.fn(() => null),
    scheduleDrumKitNote: vi.fn(),
    createOfflineTrackStrip: vi.fn(),
    connectOfflineToasterPadRoutes: vi.fn(),
    renderWithTimeout: vi.fn(),
    resolveRenderContext: vi.fn(),
    scheduleTrackClips: vi.fn(),
    sidechainStore: { value: { routes: [] as Array<Record<string, unknown>> } },
    clapAuxReturnStore: { value: { route: null as import('#/modules/Routing/events').ClapAuxReturn | null } },
    connectOfflineSidechainRoutes: vi.fn(),
    prepareOfflineSidechainCompressor: vi.fn(() => Promise.resolve()),
    getSidechainKeyDelay: vi.fn(() => 0),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        resolveClipsWithComping: offlineRenderMocks.resolveClipsWithComping,
        getTrackStoreState: offlineRenderMocks.getTrackStoreState,
    };
});

vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        ...actual,
        getAutomationLanes: offlineRenderMocks.getAutomationLanes,
    };
});

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/MIDI/useCases')>();
    return {
        ...actual,
        getMidiStoreState: offlineRenderMocks.getMidiStoreState,
    };
});

vi.mock('#/modules/Synth/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Synth/useCases')>();
    return {
        ...actual,
        getDrumKitDefByIndex: offlineRenderMocks.getDrumKitDefByIndex,
        getSynthParamsFromDevices: offlineRenderMocks.getSynthParamsFromDevices,
        scheduleDrumKitNote: offlineRenderMocks.scheduleDrumKitNote,
        scheduleKitNote: offlineRenderMocks.scheduleKitNote,
        scheduleNoteOffline: offlineRenderMocks.scheduleNoteOffline,
    };
});

vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return {
        ...actual,
        getTempoMapState: offlineRenderMocks.getTempoMapState,
        getTransportStoreValue: offlineRenderMocks.getTransportStoreValue,
    };
});

vi.mock('../../stores/audioBufferCache', () => ({
    audioBufferCache: offlineRenderMocks.audioBufferCache,
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return { ...actual, isFaustModule: offlineRenderMocks.isFaustModule };
});

vi.mock('../../repositories/faustDeviceFactory', () => ({
    createFaustDevice: offlineRenderMocks.createFaustDevice,
}));

vi.mock('../buildDeviceChain', () => ({
    buildDeviceChain: offlineRenderMocks.buildDeviceChain,
}));

vi.mock('#/modules/AudioEngine/services/deviceResolution', () => ({
    resolveDrumKit: offlineRenderMocks.resolveDrumKit,
}));

vi.mock('../../repositories/offlineScheduler/automationScheduling', () => ({
    scheduleTrackAutomation: offlineRenderMocks.scheduleTrackAutomation,
}));

vi.mock('../offlineRender/createOfflineTrackStrip', () => ({
    createOfflineTrackStrip: offlineRenderMocks.createOfflineTrackStrip,
}));

vi.mock('../offlineRender/connectOfflineToasterPadRoutes', () => ({
    connectOfflineToasterPadRoutes: offlineRenderMocks.connectOfflineToasterPadRoutes,
}));

vi.mock('../offlineRender/renderWithTimeout', () => ({
    renderWithTimeout: offlineRenderMocks.renderWithTimeout,
}));

vi.mock('../offlineRender/resolveRenderContext', () => ({
    resolveRenderContext: offlineRenderMocks.resolveRenderContext,
}));

vi.mock('#/modules/Routing/stores', () => ({
    isSavedClapDetectorRoute: () => false,
    isSavedVst3DetectorRoute: () => false,
    clapAuxReturnKey: () => 'null',
    readClapAuxReturn: (busId: string) => {
        const route = offlineRenderMocks.clapAuxReturnStore.value.route;
        return route?.busId === busId ? route : null;
    },
    readClapAuxReturnWitness: vi.fn(() => undefined),
    sidechainStore: offlineRenderMocks.sidechainStore,
    getClapAuxReturns: () => {
        const route = offlineRenderMocks.clapAuxReturnStore.value.route;
        return route ? [route] : [];
    },
    readPersistedClapAuxReturn: () => offlineRenderMocks.clapAuxReturnStore.value.route ?? undefined,
}));

vi.mock('../../repositories/offlineRouting/connectOfflineSidechainRoutes', () => ({
    connectOfflineSidechainRoutes: offlineRenderMocks.connectOfflineSidechainRoutes,
}));

vi.mock('../../repositories/devices/dynamics/prepareOfflineSidechainCompressor', () => ({
    prepareOfflineSidechainCompressor: offlineRenderMocks.prepareOfflineSidechainCompressor,
}));

vi.mock('../latencyCompensation/compensation/getSidechainKeyDelay', () => ({
    getSidechainKeyDelay: offlineRenderMocks.getSidechainKeyDelay,
}));

vi.mock('../offlineRender/scheduleTrackClips', () => ({
    scheduleTrackClips: offlineRenderMocks.scheduleTrackClips,
}));

/** What a latent built-in's throwaway engine measures, per device type, in seconds. */
const measuredLatencySeconds = vi.hoisted(() => new Map<string, number>());

vi.mock('../../repositories/deviceLatency/measureLatentDeviceLatency', () => ({
    measureLatentDeviceLatency: (deviceType: string, _parameters: unknown, sampleRate: number) =>
        Promise.resolve((measuredLatencySeconds.get(deviceType) ?? 0) * sampleRate),
}));

/** The channel bend projection the composition root hands the render; a stem must pass it on to its track's schedule. */
const channelBendProjector = () => [];

function createRenderContext(tracks: unknown[] | null) {
    return {
        projectChannelBend: channelBendProjector,
        tracks: tracks ? { selectedTrackId: null, tracks } : null,
        midi: tracks ? { notesByClipId: {}, probabilitySeed: 1 } : null,
        transport: null,
        defaultTempo: 120,
        changes: [],
        startBeat: 0,
        durationSeconds: 1,
        regionEndSeconds: 1,
        tailSeconds: 0,
        projectMidiEvents: vi.fn(),
        selectMidiEventProbability: vi.fn(() => true),
        projectChordPitch: ({ pitch }: { pitch: number }) => pitch,
        beatAtSecondsFromAnchor: vi.fn(
            (_changes: readonly unknown[], anchor: number, elapsed: number, tempo: number) =>
                anchor + (elapsed * tempo) / 60
        ),
        projectPpqEndpoints: vi.fn(({ startPpq, endPpq }: { startPpq: number; endPpq: number }) => ({
            startSamples: startPpq,
            endSamples: endPpq,
            durationSamples: endPpq - startPpq,
            startSeconds: startPpq,
            endSeconds: endPpq,
            durationSeconds: endPpq - startPpq,
        })),
        resolveTempoAtBeat: ({ defaultTempo: tempo }: { defaultTempo: number }) => tempo,
        processYeastMidi: null,
    };
}

type FakeStemContext = {
    sampleRate: number;
    destination: object;
    createGain: () => object;
    suspend: ReturnType<typeof vi.fn<(time: number) => Promise<void>>>;
    resume: ReturnType<typeof vi.fn<() => Promise<void>>>;
    close: ReturnType<typeof vi.fn<() => Promise<void>>>;
    startRendering: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
    reachCheckpoint: () => void;
    /** Ends the render now; by default resuming past the checkpoint does it. */
    finishRender: () => void;
};

/**
 * A segmented-render context that parks at its checkpoint until told. Resuming ends its render
 * unless `finishOnResume` is false, which leaves `finishRender` to the test.
 */
function createFakeStemContext(finishOnResume = true): FakeStemContext {
    let reachCheckpoint: () => void = () => undefined;
    let finishRender: (buffer: unknown) => void = () => undefined;
    const checkpointReached = new Promise<void>((resolve) => {
        reachCheckpoint = resolve;
    });
    const rendered = new Promise<unknown>((resolve) => {
        finishRender = resolve;
    });
    return {
        sampleRate: 44_100,
        destination: {},
        createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
        suspend: vi.fn(() => checkpointReached),
        resume: vi.fn(() => {
            if (finishOnResume) {
                finishRender({ id: 'buffer' });
            }
            return Promise.resolve();
        }),
        close: vi.fn(() => Promise.resolve()),
        startRendering: vi.fn(() => rendered),
        reachCheckpoint: () => {
            reachCheckpoint();
        },
        finishRender: () => {
            finishRender({ id: 'buffer' });
        },
    };
}

const clapAuxReturn = {
    busId: 'receiving-bus',
    sourceTrackId: 'keys',
    deviceId: 'generator',
    pluginId: 'clap',
    direction: 'output',
    portId: 12,
} as const;

function clapAuxExportTracks() {
    return {
        source: {
            ...createTrack({ id: clapAuxReturn.sourceTrackId, name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
            devices: [
                {
                    id: clapAuxReturn.deviceId,
                    name: 'CLAP instrument',
                    type: 'external-plugin',
                    parameterValues: {},
                    bypassed: false,
                    externalPluginId: clapAuxReturn.pluginId,
                },
            ],
        },
        bus: createTrack({ id: clapAuxReturn.busId, name: 'Return', kind: 'bus' }),
        ordinary: createTrack({ id: 'backing', name: 'Backing', kind: 'audio' }),
    };
}

function capturedClapAuxProject(tracks: Track[]): OfflineRenderProjectSource {
    return {
        tracks: { tracks, selectedTrackId: null },
        midi: null,
        transport: null,
        tempoMap: null,
        timeSignatureMap: null,
        automationLanes: [],
        takeLanes: null,
        gainEnvelopes: {},
        sidechainRoutes: [],
        grooveTemplates: null,
        chordTrack: null,
        yeastProcessorsByDevice: {},
        clapAuxReturn,
    };
}

describe('exportStems', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(null));
        offlineRenderMocks.sidechainStore.value = { routes: [] };
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector:
                () =>
                ({ events }) =>
                    events,
            selectProbability: () => true,
            createChordPitchProjector:
                () =>
                ({ pitch }) =>
                    pitch,
            evaluateAutomationValue: () => null,
        });
        configureOfflinePpqEndpointProjection({
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            project: ({ startPpq, endPpq, sampleRate }) => ({
                startSamples: startPpq * sampleRate,
                endSamples: endPpq * sampleRate,
                durationSamples: (endPpq - startPpq) * sampleRate,
                startSeconds: startPpq,
                endSeconds: endPpq,
                durationSeconds: endPpq - startPpq,
            }),
        });
    });

    it('refuses a paired capture when the first return is dormant and the second Bus is active', async () => {
        const { source, ordinary } = clapAuxExportTracks();
        const second = { ...clapAuxReturn, busId: 'return-b', portId: 81 };
        const bus = createTrack({ id: second.busId, name: 'Return B', kind: 'bus' });
        const project = {
            ...capturedClapAuxProject([source, bus, ordinary]),
            clapAuxReturn: [clapAuxReturn, second] as const,
        };

        const { resolveRenderContext } = await vi.importActual<typeof import('../offlineRender/resolveRenderContext')>(
            '../offlineRender/resolveRenderContext'
        );
        offlineRenderMocks.resolveRenderContext.mockImplementationOnce(resolveRenderContext);
        expect(() => captureOfflineRenderInput({ durationBeats: 4 }, { project })).toThrow(
            'Audio export cannot include the CLAP auxiliary return on Return B.'
        );
    });

    it('refuses stems with both live auxiliary return endpoints', async () => {
        const { source, bus, ordinary } = clapAuxExportTracks();
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([source, bus, ordinary]));
        offlineRenderMocks.clapAuxReturnStore.value.route = clapAuxReturn;
        try {
            await expect(exportStems(4)).rejects.toThrow('Audio export cannot include the CLAP auxiliary return');
        } finally {
            offlineRenderMocks.clapAuxReturnStore.value.route = null;
        }
    });

    it('refuses mixdown when the selected captured project has both endpoints and the live project has no return', async () => {
        const { source, bus, ordinary } = clapAuxExportTracks();
        const { resolveRenderContext } = await vi.importActual<typeof import('../offlineRender/resolveRenderContext')>(
            '../offlineRender/resolveRenderContext'
        );
        offlineRenderMocks.resolveRenderContext.mockImplementationOnce(resolveRenderContext);

        expect(() =>
            captureOfflineRenderInput(
                { durationBeats: 4 },
                {
                    project: capturedClapAuxProject([source, bus, ordinary]),
                }
            )
        ).toThrow('Audio export cannot include the CLAP auxiliary return');
    });

    it.each(['Bus', 'source device'] as const)(
        'captures the ordinary mix after the saved return loses its %s',
        async (missing) => {
            const { source, bus, ordinary } = clapAuxExportTracks();
            const tracks = missing === 'Bus' ? [source, ordinary] : [{ ...source, devices: [] }, bus, ordinary];
            const { resolveRenderContext } = await vi.importActual<
                typeof import('../offlineRender/resolveRenderContext')
            >('../offlineRender/resolveRenderContext');
            // The current project has the complete edge. It must not override the captured project.
            trackStore.set({ tracks: [source, bus, ordinary], selectedTrackId: null });
            offlineRenderMocks.clapAuxReturnStore.value.route = clapAuxReturn;
            offlineRenderMocks.resolveRenderContext.mockImplementationOnce(resolveRenderContext);
            try {
                const captured = captureOfflineRenderInput(
                    { durationBeats: 4 },
                    { project: capturedClapAuxProject(tracks) }
                );
                expect(captured.renderContext.tracks?.tracks).toEqual(tracks);
            } finally {
                trackStore.set(null);
                offlineRenderMocks.clapAuxReturnStore.value.route = null;
            }
        }
    );

    it('renders the ordinary stems while their saved auxiliary return has no receiving Bus', async () => {
        const { source, ordinary } = clapAuxExportTracks();
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([source, ordinary]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );
        offlineRenderMocks.clapAuxReturnStore.value.route = clapAuxReturn;
        try {
            const stems = await exportStems(4);
            expect([...stems.keys()].sort()).toEqual([ordinary.id, source.id].sort());
            expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledTimes(2);
            expect(offlineRenderMocks.clapAuxReturnStore.value.route).toEqual(clapAuxReturn);
        } finally {
            offlineRenderMocks.clapAuxReturnStore.value.route = null;
            vi.unstubAllGlobals();
        }
    });

    it('returns empty map when track or midi state is missing', async () => {
        const stems = await exportStems(4);
        expect(stems.size).toBe(0);
    });

    it('refuses a real Faust factory failure instead of returning the other stems', async () => {
        const { createOfflineTrackStrip } = await vi.importActual<
            typeof import('../offlineRender/createOfflineTrackStrip')
        >('../offlineRender/createOfflineTrackStrip');
        const { buildDeviceChain } = await vi.importActual<typeof import('../buildDeviceChain')>('../buildDeviceChain');
        offlineRenderMocks.createOfflineTrackStrip.mockImplementation(createOfflineTrackStrip);
        offlineRenderMocks.buildDeviceChain.mockImplementation(buildDeviceChain);
        offlineRenderMocks.isFaustModule.mockImplementation((type: string) => type === 'faust-x');
        offlineRenderMocks.createFaustDevice.mockRejectedValue(new Error('worklet module unavailable'));
        const track = (id: string) => ({
            id,
            name: id,
            kind: 'midi',
            disabled: false,
            muted: false,
            gain: 1,
            pan: 0,
            clips: [],
            devices: [],
            freezeState: { status: 'unfrozen' },
        });
        offlineRenderMocks.resolveRenderContext.mockReturnValue(
            createRenderContext([
                track('Keys'),
                {
                    ...track('Delay Bus'),
                    devices: [
                        {
                            id: 'tape',
                            name: 'Tape Delay',
                            type: 'faust-x',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
                track('Bass'),
            ])
        );
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'buffer' });
        class Context {
            readonly destination = {};
            readonly sampleRate = 44_100;
            createGain() {
                return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
            }
            createStereoPanner() {
                return { pan: { value: 0 }, connect: vi.fn() };
            }
        }
        vi.stubGlobal('OfflineAudioContext', Context);
        vi.stubGlobal('AudioWorkletNode', undefined);
        try {
            await expect(exportStems(4)).rejects.toMatchObject({
                _tag: 'Export',
                failureKind: 'faust-device',
                message: expect.stringMatching(/Delay Bus.*Tape Delay.*worklet module unavailable/),
            });
            expect(offlineRenderMocks.renderWithTimeout).toHaveBeenCalledTimes(1);
            expect(isExportActive()).toBe(false);
        } finally {
            offlineRenderMocks.isFaustModule.mockReturnValue(false);
            vi.unstubAllGlobals();
        }
    });

    it('emits no stem or offline context for a dormant VCA, including Toaster residue', async () => {
        const dormantVca = {
            id: 'vca-1',
            kind: 'vca',
            disabled: false,
            muted: false,
            devices: [{ id: 'd1', type: 'toaster' }],
        };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([dormantVca]));
        const OfflineContext = vi.fn();
        vi.stubGlobal('OfflineAudioContext', OfflineContext);

        const stems = await exportStems(4);

        expect(stems.size).toBe(0);
        expect(OfflineContext).not.toHaveBeenCalled();
    });

    it('exports one grouped Toaster stem with its pad children while excluding duplicate child stems', async () => {
        const toasterFolder = {
            id: 'toaster-folder',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device', type: 'toaster' }],
        };
        const padChild = {
            id: 'kick-pad',
            kind: 'midi',
            parentId: toasterFolder.id,
            disabled: false,
            devices: [],
            freezeState: { status: 'unfrozen' },
        };
        const ordinaryFolder = {
            id: 'ordinary-folder',
            kind: 'folder',
            disabled: false,
            devices: [],
        };
        const parentInput = {};
        const parentOutput = { connect: vi.fn() };
        const childOutput = { connect: vi.fn() };
        const renderedBuffer = { id: 'toaster-stem' };
        const allTracks = [toasterFolder, padChild, ordinaryFolder];
        const groupedTracks = [toasterFolder, padChild];
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(allTracks));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValueOnce({
            inputNode: parentInput,
            faderNode: {},
            panNode: {},
            outputNode: parentOutput,
            deviceEntries: [],
        });
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValueOnce({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: childOutput,
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue(renderedBuffer);
        const OfflineContext = vi.fn(function OfflineContext() {
            return {
                destination: {},
                createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
            };
        });
        vi.stubGlobal('OfflineAudioContext', OfflineContext);

        const rack = [
            {
                id: 'lfo',
                name: 'LFO',
                trackId: 'toaster-folder',
                kind: 'lfo' as const,
                config: { kind: 'lfo' as const, waveform: 'square' as const, rate: 2, sync: true, phase: 0, depth: 1 },
                mappings: [
                    { targetTrackId: 'toaster-folder', targetDeviceId: 'synth-1', targetParamId: 'release', amount: 1 },
                ],
                enabled: true,
            },
        ];
        const stems = await exportStems({ durationBeats: 4, modulators: rack });
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ modulators: rack })
        );
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ modulators: rack })
        );

        expect(OfflineContext).toHaveBeenCalledTimes(1);
        expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledTimes(2);
        // Stem path opts out of baked-in mute (M-037); neither track is in a VCA
        // group, so the group master resolves to a no-op multiplier.
        expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledWith(expect.anything(), toasterFolder, {
            honorMuted: false,
            vcaMultiplier: 1,
            cancellationSignal: expect.any(AbortSignal),
            refuseFailedFaustDevices: true,
            deviceLatencyMs: expect.any(Map),
            panLawDb: DEFAULT_PAN_LAW_DB,
        });
        expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledWith(expect.anything(), padChild, {
            honorMuted: false,
            vcaMultiplier: 1,
            cancellationSignal: expect.any(AbortSignal),
            refuseFailedFaustDevices: true,
            deviceLatencyMs: expect.any(Map),
            panLawDb: DEFAULT_PAN_LAW_DB,
        });
        expect(offlineRenderMocks.connectOfflineToasterPadRoutes).toHaveBeenCalledWith(
            expect.objectContaining({ tracks: groupedTracks })
        );
        const padLeaf = childOutput.connect.mock.calls[0]![0] as {
            gain: { value: number };
            connect: ReturnType<typeof vi.fn>;
        };
        expect(padLeaf.gain.value).toBe(1);
        expect(padLeaf.connect).toHaveBeenCalledWith(parentInput, 0, 0);
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({
                track: toasterFolder,
                allTracks: groupedTracks,
                honorMuted: false,
                projections: expect.objectContaining({ projectChannelBend: channelBendProjector }),
            })
        );
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ track: { ...padChild, clips: [] }, allTracks: groupedTracks, honorMuted: false })
        );
        expect(stems).toEqual(new Map([['toaster-folder', renderedBuffer]]));
    });

    it('keeps a child stem when its Toaster-bearing parent cannot own a grouped stem', async () => {
        const dormantVca = {
            id: 'vca-1',
            kind: 'vca',
            disabled: false,
            devices: [{ id: 'd1', type: 'toaster' }],
        };
        const child = { id: 'midi-child', kind: 'midi', parentId: dormantVca.id, disabled: false, devices: [] };
        const renderedBuffer = { id: 'child-stem' };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([dormantVca, child]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue(renderedBuffer);
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        const stems = await exportStems(4);

        expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledTimes(1);
        expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledWith(expect.anything(), child, {
            honorMuted: false,
            vcaMultiplier: 1,
            cancellationSignal: expect.any(AbortSignal),
            refuseFailedFaustDevices: true,
            deviceLatencyMs: expect.any(Map),
            panLawDb: DEFAULT_PAN_LAW_DB,
        });
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({
                track: child,
                allTracks: [child],
                projections: expect.objectContaining({ projectChannelBend: channelBendProjector }),
            })
        );
        expect(stems).toEqual(new Map([[child.id, renderedBuffer]]));
    });

    it('exports a seventeenth Toaster-folder child independently instead of dropping it', async () => {
        const toasterFolder = {
            id: 'toaster-folder',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device', type: 'toaster' }],
        };
        const children = Array.from({ length: 17 }, (_, index) => ({
            id: `child-${index}`,
            kind: 'midi',
            parentId: toasterFolder.id,
            disabled: false,
            devices: [],
            freezeState: { status: 'unfrozen' },
        }));
        const renderedBuffer = { id: 'stem' };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([toasterFolder, ...children]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue(renderedBuffer);
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        const stems = await exportStems(4);

        expect(stems.has(toasterFolder.id)).toBe(true);
        expect(stems.has(children[16]!.id)).toBe(true);
        expect(stems.size).toBe(2);
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: toasterFolder, allTracks: [toasterFolder, ...children.slice(0, 16)] })
        );
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: children[16], allTracks: [children[16]] })
        );
    });

    it('schedules every stem against the context’s region end, not the tail-inclusive render length', async () => {
        const toasterFolder = {
            id: 'toaster-folder',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device', type: 'toaster' }],
        };
        const child = {
            id: 'child',
            kind: 'midi',
            parentId: toasterFolder.id,
            disabled: false,
            devices: [],
            freezeState: { status: 'unfrozen' },
        };
        // The region ends at 1 s and a 2 s tail follows it.
        offlineRenderMocks.resolveRenderContext.mockReturnValue({
            ...createRenderContext([toasterFolder, child]),
            durationSeconds: 3,
            regionEndSeconds: 1,
            tailSeconds: 2,
        });
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        await exportStems(4);

        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledTimes(2);
        // A grouped pad is scheduled without clips of its own.
        for (const track of [toasterFolder, { ...child, clips: [] }]) {
            expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
                expect.objectContaining({ track, regionEndSeconds: 1, durationSeconds: 3 })
            );
        }
    });

    it('isolates each grouped stem to pads owned by its Toaster parent', async () => {
        const parentA = {
            id: 'toaster-a',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device-a', type: 'toaster' }],
        };
        const parentB = {
            id: 'toaster-b',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device-b', type: 'toaster' }],
        };
        const padA = {
            id: 'pad-a',
            kind: 'midi',
            parentId: parentA.id,
            disabled: false,
            devices: [],
            freezeState: { status: 'unfrozen' },
        };
        const padB = { ...padA, id: 'pad-b', parentId: parentB.id };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([parentA, padA, parentB, padB]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        await exportStems(4);

        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: parentA, allTracks: [parentA, padA] })
        );
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: parentB, allTracks: [parentB, padB] })
        );
    });

    it('keeps disabled pad placeholders so later pad indexes remain canonical', async () => {
        const parent = {
            id: 'toaster-parent',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device', type: 'toaster' }],
        };
        const disabledPad = {
            id: 'pad-0',
            kind: 'midi',
            parentId: parent.id,
            disabled: true,
            devices: [],
            freezeState: { status: 'unfrozen' },
        };
        const activePad = { ...disabledPad, id: 'pad-1', disabled: false };
        const topology = [parent, disabledPad, activePad];
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(topology));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        await exportStems(4);

        // Matched on any options, so this stays a claim about the pad never being
        // stripped rather than one about the options object's exact shape.
        expect(offlineRenderMocks.createOfflineTrackStrip).not.toHaveBeenCalledWith(
            expect.anything(),
            disabledPad,
            expect.anything()
        );
        expect(offlineRenderMocks.createOfflineTrackStrip).toHaveBeenCalledWith(expect.anything(), activePad, {
            honorMuted: false,
            vcaMultiplier: 1,
            cancellationSignal: expect.any(AbortSignal),
            refuseFailedFaustDevices: true,
            deviceLatencyMs: expect.any(Map),
            panLawDb: DEFAULT_PAN_LAW_DB,
        });
        expect(offlineRenderMocks.connectOfflineToasterPadRoutes).toHaveBeenCalledWith(
            expect.objectContaining({ tracks: topology })
        );
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: parent, allTracks: topology })
        );
    });

    it('removes frozen pad clips from the parent view while rendering the child buffer once', async () => {
        const parent = {
            id: 'toaster-parent',
            kind: 'folder',
            disabled: false,
            devices: [{ id: 'toaster-device', type: 'toaster' }],
        };
        const clip = { id: 'stale-midi-clip' };
        const frozenPad = {
            id: 'frozen-pad',
            kind: 'midi',
            parentId: parent.id,
            disabled: false,
            devices: [],
            clips: [clip],
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer' },
        };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([parent, frozenPad]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        await exportStems(4);

        const frozenTopology = [parent, { ...frozenPad, clips: [] }];
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: parent, allTracks: frozenTopology })
        );
        expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
            expect.objectContaining({ track: { ...frozenPad, clips: [] }, allTracks: frozenTopology })
        );
    });

    // FX-9 — a sidechain compressor is an insert on the stem's *own* track, so its
    // ducking is part of that track's processed output. Each stem renders in its
    // own OfflineAudioContext holding only that track, so the key source was
    // absent and the compressor ran with a dead sidechain input: the stem carried
    // the compressor but none of its gain reduction, and no sum of the stems could
    // reproduce the mixdown. The key source is now built into the stem's context
    // as a silent auxiliary — it drives the detector and never reaches the output.
    describe('sidechain keys in stems (FX-9)', () => {
        const compressorDevice = { id: 'comp-1', type: 'builtin-sidechain-compressor', bypassed: false };

        const keyedPair = () => [
            {
                id: 'kick',
                kind: 'audio',
                disabled: false,
                muted: false,
                devices: [],
                freezeState: { status: 'unfrozen' },
            },
            {
                id: 'bass',
                kind: 'audio',
                disabled: false,
                muted: false,
                devices: [compressorDevice],
                freezeState: { status: 'unfrozen' },
            },
        ];

        function primeStemRender() {
            offlineRenderMocks.buildDeviceChain.mockResolvedValue([]);
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation(() =>
                Promise.resolve({
                    inputNode: { connect: vi.fn() },
                    preFaderTap: { connect: vi.fn() },
                    faderNode: {},
                    postFaderGain: {},
                    panNode: {},
                    outputNode: { connect: vi.fn() },
                    deviceEntries: [],
                })
            );
            offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
            vi.stubGlobal(
                'OfflineAudioContext',
                vi.fn(function OfflineContext() {
                    return {
                        destination: { id: 'destination' },
                        createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                    };
                })
            );
        }

        const stripsForStem = (stemTrackId: string) =>
            offlineRenderMocks.connectOfflineSidechainRoutes.mock.calls
                .map((call) => call[0] as { trackStripsById: Map<string, unknown> })
                .find((input) => input.trackStripsById.has(stemTrackId))?.trackStripsById;

        const scheduleCountFor = (trackId: string) =>
            offlineRenderMocks.scheduleTrackClips.mock.calls.filter(
                (call) => (call[0] as { track: { id: string } }).track.id === trackId
            ).length;

        it.each([
            { source: 'direct', bypassed: false, routed: true, expected: true, expectedKeyRegistration: true },
            { source: 'indirect', bypassed: false, routed: true, expected: true, expectedKeyRegistration: true },
            { source: 'direct', bypassed: true, routed: true, expected: false, expectedKeyRegistration: false },
            { source: 'direct', bypassed: false, routed: false, expected: false, expectedKeyRegistration: undefined },
        ])(
            'registers the rate module before building a $source key (bypassed=$bypassed, routed=$routed)',
            async ({ source, bypassed, routed, expected, expectedKeyRegistration }) => {
                const { bitcrusherRateProcessorUrl } = await import('../../engine/workletProcessorUrls');
                primeStemRender();
                const bitcrusher = { id: 'key-crusher', type: 'builtin-bitcrusher', bypassed };
                const keyTrackId = source === 'indirect' ? 'trigger' : 'kick';
                const tracks = keyedPair().map((track) => {
                    if (track.id !== 'kick') {
                        return track;
                    }
                    return {
                        ...track,
                        devices: source === 'indirect' ? [{ ...compressorDevice, id: 'key-comp' }] : [bitcrusher],
                    };
                });
                if (source === 'indirect') {
                    tracks.push({ ...tracks[0]!, id: 'trigger', devices: [bitcrusher] });
                }
                offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(tracks));
                offlineRenderMocks.sidechainStore.value = { routes: [] };
                if (routed) {
                    offlineRenderMocks.sidechainStore.value.routes.push({
                        sourceTrackId: 'kick',
                        targetTrackId: 'bass',
                        targetDeviceId: 'comp-1',
                    });
                    if (source === 'indirect') {
                        offlineRenderMocks.sidechainStore.value.routes.push({
                            sourceTrackId: 'trigger',
                            targetTrackId: 'kick',
                            targetDeviceId: 'key-comp',
                        });
                    }
                }
                const modulesByContext = new WeakMap<object, Set<string>>();
                class Context {
                    readonly destination = { id: 'destination' };
                    readonly audioWorklet = {
                        addModule: vi.fn(async (url: string) => {
                            await Promise.resolve();
                            modulesByContext.get(this)!.add(url);
                        }),
                    };
                    createGain() {
                        return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
                    }
                    constructor() {
                        modulesByContext.set(this, new Set());
                    }
                }
                vi.stubGlobal('OfflineAudioContext', Context);
                const stripBuilds: { ctx: object; trackId: string; rateRegistered: boolean }[] = [];
                const createStrip = offlineRenderMocks.createOfflineTrackStrip.getMockImplementation()!;
                offlineRenderMocks.createOfflineTrackStrip.mockImplementation((ctx, track, options) => {
                    stripBuilds.push({
                        ctx,
                        trackId: track.id,
                        rateRegistered: modulesByContext.get(ctx)!.has(bitcrusherRateProcessorUrl),
                    });
                    return createStrip(ctx, track, options);
                });

                await exportStems(4);

                const bassBuild = stripBuilds.find((build) => build.trackId === 'bass');
                expect(bassBuild).toBeDefined();
                const ownKeyBuild = stripBuilds.find(
                    (build) =>
                        build.ctx !== bassBuild!.ctx &&
                        build.trackId === keyTrackId &&
                        stripBuilds.every((other) => other.ctx !== build.ctx || other.trackId === keyTrackId)
                );
                expect(ownKeyBuild).toBeDefined();
                expect(ownKeyBuild!.rateRegistered).toBe(!bypassed);
                // Snapshot at construction: registration on the key's independent
                // stem, or after this strip was built, cannot satisfy this check.
                const keyBuild = stripBuilds.find(
                    (build) => build.ctx === bassBuild!.ctx && build.trackId === keyTrackId
                );
                expect(keyBuild?.rateRegistered).toBe(expectedKeyRegistration);
                expect(bassBuild!.rateRegistered).toBe(expected);
            }
        );

        it('refuses when an auxiliary sidechain key cannot load its Faust effect', async () => {
            const { createOfflineTrackStrip } = await vi.importActual<
                typeof import('../offlineRender/createOfflineTrackStrip')
            >('../offlineRender/createOfflineTrackStrip');
            const { buildDeviceChain } =
                await vi.importActual<typeof import('../buildDeviceChain')>('../buildDeviceChain');
            primeStemRender();
            const mockStrip = offlineRenderMocks.createOfflineTrackStrip.getMockImplementation()!;
            const keyedContexts = new Set<OfflineAudioContext>();
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation((ctx, track, options) => {
                if (track.id === 'bass') {
                    keyedContexts.add(ctx);
                }
                if (track.id === 'kick' && keyedContexts.has(ctx)) {
                    return createOfflineTrackStrip(ctx, track, options);
                }
                return mockStrip(ctx, track, options);
            });
            offlineRenderMocks.buildDeviceChain.mockImplementation(buildDeviceChain);
            offlineRenderMocks.isFaustModule.mockImplementation((type: string) => type === 'faust-x');
            offlineRenderMocks.createFaustDevice.mockRejectedValue(new Error('key worklet unavailable'));
            const pair = keyedPair().map((track) => {
                if (track.id !== 'kick') {
                    return { ...track, name: 'Bass', gain: 1, pan: 0 };
                }
                return {
                    ...track,
                    name: 'Kick Key',
                    gain: 1,
                    pan: 0,
                    devices: [
                        {
                            id: 'key-delay',
                            name: 'Key Delay',
                            type: 'faust-x',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                };
            });
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(pair));
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            class Context {
                readonly destination = {};
                readonly sampleRate = 44_100;
                createGain() {
                    return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
                }
                createStereoPanner() {
                    return { pan: { value: 0 }, connect: vi.fn() };
                }
            }
            vi.stubGlobal('OfflineAudioContext', Context);
            vi.stubGlobal('AudioWorkletNode', undefined);
            try {
                await expect(exportStems(4)).rejects.toMatchObject({
                    _tag: 'Export',
                    message: expect.stringMatching(/Kick Key.*Key Delay.*key worklet unavailable/),
                });
            } finally {
                offlineRenderMocks.isFaustModule.mockReturnValue(false);
                vi.unstubAllGlobals();
            }
        });

        it('wires the key source into the keyed track’s stem so its ducking survives the export', async () => {
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            const context = createRenderContext(keyedPair());
            offlineRenderMocks.resolveRenderContext.mockReturnValue(context);
            primeStemRender();

            await exportStems(4);

            const bassStrips = stripsForStem('bass');
            expect(bassStrips?.has('kick')).toBe(true);
            // 'kick' is scheduled twice: once as its own stem, once as the key
            // driving the compressor in the 'bass' stem's context.
            expect(scheduleCountFor('kick')).toBe(2);
            // Both the grouped stem and its key-source pass receive the captured inverse.
            const kickSchedules = offlineRenderMocks.scheduleTrackClips.mock.calls.filter(
                (call) => (call[0] as { track: { id: string } }).track.id === 'kick'
            );
            expect(kickSchedules).toHaveLength(2);
            for (const call of kickSchedules) {
                expect(call[0]).toMatchObject({
                    projections: {
                        beatAtSecondsFromAnchor: context.beatAtSecondsFromAnchor,
                        projectChannelBend: channelBendProjector,
                    },
                });
            }
            // The key-source strip carries the stem set's cancellation scope
            // (#4440). 'kick' is built twice here — once as its own stem through
            // the grouped loop, once as the bass stem's key source — and an
            // any-call pin would let the grouped call satisfy the matcher while
            // the key-site threading regressed, so every kick call must carry it.
            const kickStripCalls = offlineRenderMocks.createOfflineTrackStrip.mock.calls.filter(
                (call) => (call[1] as { id: string }).id === 'kick'
            );
            expect(kickStripCalls).toHaveLength(2);
            for (const call of kickStripCalls) {
                expect(call[2]).toMatchObject({ cancellationSignal: expect.any(AbortSignal) });
            }
        });

        it('schedules the key source against the region end too, not the tail-inclusive render length', async () => {
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            // The region ends at 1 s and a 2 s tail follows it.
            offlineRenderMocks.resolveRenderContext.mockReturnValue({
                ...createRenderContext(keyedPair()),
                durationSeconds: 3,
                regionEndSeconds: 1,
                tailSeconds: 2,
            });
            primeStemRender();

            await exportStems(4);

            const kickSchedules = offlineRenderMocks.scheduleTrackClips.mock.calls.filter(
                (call) => (call[0] as { track: { id: string } }).track.id === 'kick'
            );
            expect(kickSchedules).toHaveLength(2);
            for (const call of kickSchedules) {
                expect(call[0]).toMatchObject({ regionEndSeconds: 1 });
            }
        });

        it('keeps the key source out of the stem’s audio, so only the keyed track is heard', async () => {
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(keyedPair()));
            primeStemRender();

            await exportStems(4);

            const bassStrips = stripsForStem('bass');
            const keyStrip = bassStrips?.get('kick') as { outputNode: { connect: ReturnType<typeof vi.fn> } };
            const stemStrip = bassStrips?.get('bass') as { outputNode: { connect: ReturnType<typeof vi.fn> } };
            // The keyed track reaches the destination; its key source never does.
            const stemLeaf = stemStrip.outputNode.connect.mock.calls[0]![0] as {
                gain: { value: number };
                connect: ReturnType<typeof vi.fn>;
            };
            expect(stemLeaf.gain.value).toBe(1);
            expect(stemLeaf.connect).toHaveBeenCalledWith({ id: 'destination' }, 0, 0);
            expect(keyStrip.outputNode.connect).not.toHaveBeenCalled();
        });

        it('aligns the stem key with the same delay resolver the mixdown uses, over the resolved figures', async () => {
            const route = { sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' };
            offlineRenderMocks.sidechainStore.value = { routes: [route] };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(keyedPair()));
            primeStemRender();

            await exportStems(4);

            const call = offlineRenderMocks.connectOfflineSidechainRoutes.mock.calls
                .map((entry) => entry[0] as { keyDelaySecFor: (keyed: typeof route) => number })
                .at(0);
            call?.keyDelaySecFor(route);
            expect(offlineRenderMocks.getSidechainKeyDelay).toHaveBeenCalledWith(
                route,
                expect.objectContaining({ deviceLatencyMs: expect.any(Map) })
            );
        });

        it('does the key wiring only for the stem that owns the compressor, not for the source track’s own stem', async () => {
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(keyedPair()));
            primeStemRender();

            await exportStems(4);

            // Two stems render; only 'bass' hosts a keyed device, so only its
            // context is prepared and wired. 'kick' stays a plain single-track stem.
            expect(offlineRenderMocks.connectOfflineSidechainRoutes).toHaveBeenCalledTimes(1);
            expect(offlineRenderMocks.prepareOfflineSidechainCompressor).toHaveBeenCalledTimes(1);
            expect(scheduleCountFor('bass')).toBe(1);
        });

        it('builds one shared key strip when two compressors on the stem share a source', async () => {
            const tracks = keyedPair();
            tracks[1]!.devices = [
                compressorDevice,
                { id: 'comp-2', type: 'builtin-sidechain-compressor', bypassed: false },
            ];
            offlineRenderMocks.sidechainStore.value = {
                routes: [
                    { sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' },
                    { sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-2' },
                ],
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(tracks));
            primeStemRender();

            await exportStems(4);

            const bassStrips = stripsForStem('bass');
            expect(bassStrips?.size).toBe(2);
            // Scheduled twice overall: once as its own stem, once as the shared key.
            expect(scheduleCountFor('kick')).toBe(2);
        });

        it('ignores a route whose target device is bypassed, leaving that stem unducked', async () => {
            const tracks = keyedPair();
            tracks[1]!.devices = [{ ...compressorDevice, bypassed: true }];
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(tracks));
            primeStemRender();

            await exportStems(4);

            expect(offlineRenderMocks.connectOfflineSidechainRoutes).not.toHaveBeenCalled();
            // 'kick' is still scheduled once, as its own stem — but never a second
            // time as a key, because a bypassed compressor needs none.
            expect(scheduleCountFor('kick')).toBe(1);
        });

        it('wires no keys for a project with no routes but still prepares the unkeyed compressor worklet', async () => {
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(keyedPair()));
            primeStemRender();

            await exportStems(4);

            expect(offlineRenderMocks.connectOfflineSidechainRoutes).not.toHaveBeenCalled();
            // Only 'bass' hosts a sidechain compressor, so only its stem prepares the worklet.
            expect(offlineRenderMocks.prepareOfflineSidechainCompressor).toHaveBeenCalledTimes(1);
        });

        it('prepares no sidechain worklet when no stem hosts a sidechain compressor', async () => {
            const tracks = keyedPair();
            tracks[1]!.devices = [];
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(tracks));
            primeStemRender();

            await exportStems(4);

            expect(offlineRenderMocks.prepareOfflineSidechainCompressor).not.toHaveBeenCalled();
        });

        describe('a key that is itself sidechain-keyed', () => {
            const audioTrack = (id: string, devices: unknown[] = []) => ({
                id,
                kind: 'audio',
                disabled: false,
                muted: false,
                devices,
                freezeState: { status: 'unfrozen' },
            });
            const compressor = (id: string) => ({ id, type: 'builtin-sidechain-compressor', bypassed: false });

            const stripIds = (input: { trackStripsById: Map<string, unknown> } | undefined) =>
                Array.from(input?.trackStripsById.keys() ?? []).toSorted();

            const wiringFor = (stemTrackId: string, ownerTrackId: string) =>
                offlineRenderMocks.connectOfflineSidechainRoutes.mock.calls
                    .map(
                        (call) =>
                            call[0] as {
                                routes: { sourceTrackId: string; targetTrackId: string }[];
                                trackStripsById: Map<string, unknown>;
                            }
                    )
                    .find(
                        (input) =>
                            input.trackStripsById.has(stemTrackId) &&
                            input.routes.some((route) => route.targetTrackId === ownerTrackId)
                    );

            it('builds the key’s own key and wires every hop, so A ducks on the ducked B', async () => {
                // A is keyed by B, B is keyed by C: live and mixdown duck B on C first.
                offlineRenderMocks.resolveRenderContext.mockReturnValue(
                    createRenderContext([
                        audioTrack('a', [compressor('comp-a')]),
                        audioTrack('b', [compressor('comp-b')]),
                        audioTrack('c'),
                    ])
                );
                offlineRenderMocks.sidechainStore.value = {
                    routes: [
                        { sourceTrackId: 'b', targetTrackId: 'a', targetDeviceId: 'comp-a' },
                        { sourceTrackId: 'c', targetTrackId: 'b', targetDeviceId: 'comp-b' },
                    ],
                };
                primeStemRender();

                await exportStems(4);

                const stemA = wiringFor('a', 'a');
                expect(stripIds(stemA)).toEqual(['a', 'b', 'c']);
                expect(
                    stemA?.routes.map((route) => `${route.sourceTrackId}>${route.targetTrackId}`).toSorted()
                ).toEqual(['b>a', 'c>b']);
                // Neither key is summed into stem A: only A reaches the destination.
                for (const keyId of ['b', 'c']) {
                    const keyStrip = stemA?.trackStripsById.get(keyId) as {
                        outputNode: { connect: ReturnType<typeof vi.fn> };
                    };
                    expect(keyStrip.outputNode.connect).not.toHaveBeenCalled();
                }
            });

            it('leaves the stem of the middle track keyed by C alone, as before', async () => {
                offlineRenderMocks.resolveRenderContext.mockReturnValue(
                    createRenderContext([
                        audioTrack('a', [compressor('comp-a')]),
                        audioTrack('b', [compressor('comp-b')]),
                        audioTrack('c'),
                    ])
                );
                offlineRenderMocks.sidechainStore.value = {
                    routes: [
                        { sourceTrackId: 'b', targetTrackId: 'a', targetDeviceId: 'comp-a' },
                        { sourceTrackId: 'c', targetTrackId: 'b', targetDeviceId: 'comp-b' },
                    ],
                };
                primeStemRender();

                await exportStems(4);

                const stemB = offlineRenderMocks.connectOfflineSidechainRoutes.mock.calls
                    .map((call) => call[0] as { routes: unknown[]; trackStripsById: Map<string, unknown> })
                    .find((input) => !input.trackStripsById.has('a') && input.trackStripsById.has('b'));
                expect(stripIds(stemB)).toEqual(['b', 'c']);
                expect(stemB?.routes).toHaveLength(1);
            });

            it('terminates on a keying cycle and builds each track once', async () => {
                offlineRenderMocks.resolveRenderContext.mockReturnValue(
                    createRenderContext([
                        audioTrack('a', [compressor('comp-a')]),
                        audioTrack('b', [compressor('comp-b')]),
                    ])
                );
                offlineRenderMocks.sidechainStore.value = {
                    routes: [
                        { sourceTrackId: 'b', targetTrackId: 'a', targetDeviceId: 'comp-a' },
                        { sourceTrackId: 'a', targetTrackId: 'b', targetDeviceId: 'comp-b' },
                    ],
                };
                primeStemRender();

                await exportStems(4);

                const stemA = wiringFor('a', 'a');
                expect(stripIds(stemA)).toEqual(['a', 'b']);
                expect(stemA?.routes).toHaveLength(2);
                // 'b' is scheduled as its own stem and once as stem A's key; 'a' once as its own stem
                // and once as stem B's key. Never a third time from the cycle.
                expect(scheduleCountFor('a')).toBe(2);
                expect(scheduleCountFor('b')).toBe(2);
            });

            it('ignores a bypassed compressor on a key, so its own key is not built', async () => {
                offlineRenderMocks.resolveRenderContext.mockReturnValue(
                    createRenderContext([
                        audioTrack('a', [compressor('comp-a')]),
                        audioTrack('b', [{ ...compressor('comp-b'), bypassed: true }]),
                        audioTrack('c'),
                    ])
                );
                offlineRenderMocks.sidechainStore.value = {
                    routes: [
                        { sourceTrackId: 'b', targetTrackId: 'a', targetDeviceId: 'comp-a' },
                        { sourceTrackId: 'c', targetTrackId: 'b', targetDeviceId: 'comp-b' },
                    ],
                };
                primeStemRender();

                await exportStems(4);

                const stemA = wiringFor('a', 'a');
                expect(stripIds(stemA)).toEqual(['a', 'b']);
                expect(stemA?.routes).toHaveLength(1);
            });
        });

        it('drops a route whose key source is missing from the project', async () => {
            offlineRenderMocks.sidechainStore.value = {
                routes: [{ sourceTrackId: 'ghost', targetTrackId: 'bass', targetDeviceId: 'comp-1' }],
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(keyedPair()));
            primeStemRender();

            await exportStems(4);

            expect(offlineRenderMocks.connectOfflineSidechainRoutes).not.toHaveBeenCalled();
        });
    });

    describe('bus and send routing in stems (#9020)', () => {
        type FakeGainNode = {
            gain: { value: number };
            connect: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
        };

        type FakeStemGraph = {
            ctx: { destination: { id: string } };
            strips: Map<
                string,
                {
                    inputNode: FakeGainNode;
                    preFaderTap: FakeGainNode;
                    faderNode: FakeGainNode;
                    postFaderGain: FakeGainNode;
                    panNode: Record<string, unknown>;
                    outputNode: FakeGainNode;
                    deviceEntries: unknown[];
                }
            >;
        };

        function makeGain(value = 1): FakeGainNode {
            return {
                gain: { value },
                connect: vi.fn(),
                disconnect: vi.fn(),
            };
        }

        afterEach(() => {
            vi.unstubAllGlobals();
        });

        function isConnectableNode(node: unknown): node is FakeGainNode {
            return typeof node === 'object' && node !== null && 'connect' in node && typeof node.connect === 'function';
        }

        function reachesNode(source: FakeGainNode, target: object, visited = new Set<object>()): boolean {
            if (visited.has(source)) {
                return false;
            }
            visited.add(source);
            for (const call of source.connect.mock.calls) {
                const next: unknown = call[0];
                if (!next || typeof next !== 'object') {
                    continue;
                }
                if (next === target) {
                    return true;
                }
                if (isConnectableNode(next) && reachesNode(next, target, visited)) {
                    return true;
                }
            }
            return false;
        }

        function primeStemRoutingRender() {
            const contexts: FakeStemGraph[] = [];
            const contextByObj = new WeakMap<object, FakeStemGraph>();

            vi.stubGlobal(
                'OfflineAudioContext',
                vi.fn(function OfflineContext() {
                    const ctx = {
                        sampleRate: 48_000,
                        destination: { id: 'destination' },
                        createGain: () => makeGain(1),
                    };
                    const graph: FakeStemGraph = { ctx, strips: new Map() };
                    contexts.push(graph);
                    contextByObj.set(ctx, graph);
                    return ctx;
                })
            );

            offlineRenderMocks.buildDeviceChain.mockResolvedValue([]);
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation((ctx: object, track: { id: string }) => {
                const strip = {
                    inputNode: makeGain(1),
                    preFaderTap: makeGain(1),
                    faderNode: makeGain(1),
                    postFaderGain: makeGain(1),
                    panNode: {},
                    outputNode: makeGain(1),
                    deviceEntries: [],
                };
                contextByObj.get(ctx)?.strips.set(track.id, strip);
                return Promise.resolve(strip);
            });
            offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });

            return contexts;
        }

        it('feeds a post-fader send into the bus stem at send level without routing the feeder to destination', async () => {
            const guitar = {
                id: 'guitar',
                name: 'Guitar',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [{ busId: 'reverb-bus', level: 0.5, preFader: false }],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const reverbBus = {
                id: 'reverb-bus',
                name: 'Reverb',
                kind: 'bus',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([guitar, reverbBus]));
            const contexts = primeStemRoutingRender();

            await exportStems(4);

            const busContext = contexts.find((entry) => entry.strips.has('reverb-bus'));
            expect(busContext).toBeDefined();
            const guitarStrip = busContext!.strips.get('guitar');
            const busStrip = busContext!.strips.get('reverb-bus');
            expect(guitarStrip).toBeDefined();
            expect(busStrip).toBeDefined();

            const sendGain = guitarStrip!.outputNode.connect.mock.calls[0]?.[0] as FakeGainNode | undefined;
            expect(sendGain).toBeDefined();
            expect(sendGain!.gain.value).toBe(0.5);
            const sumLeaf = sendGain!.connect.mock.calls[0]?.[0] as FakeGainNode | undefined;
            expect(sumLeaf).toBeDefined();
            expect(sumLeaf!.gain.value).toBe(1);
            expect(sumLeaf!.connect).toHaveBeenCalledWith(busStrip!.inputNode, 0, 0);
            expect(reachesNode(guitarStrip!.outputNode, busContext!.ctx.destination)).toBe(false);

            const guitarBusSchedule = offlineRenderMocks.scheduleTrackClips.mock.calls
                .map(
                    (call) =>
                        call[0] as {
                            offlineCtx: object;
                            track: { id: string };
                            sendAutomationParams?: ReadonlyMap<string, AudioParam>;
                        }
                )
                .find((arg) => arg.offlineCtx === busContext!.ctx && arg.track.id === 'guitar');
            expect(guitarBusSchedule?.sendAutomationParams?.get('send:reverb-bus')).toBe(sendGain!.gain);
        });

        it('honors track mute and VCA mute on feeders while keeping pre-fader sends on preFaderTap and muted bus stems exporting with honorMuted=false', async () => {
            const vca = {
                id: 'vca-1',
                name: 'Drum VCA',
                kind: 'vca',
                disabled: false,
                muted: true,
                gain: 1,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const mutedTrack = {
                id: 'muted-vox',
                name: 'Muted Vox',
                kind: 'audio',
                disabled: false,
                muted: true,
                vcaGroupId: null,
                outputId: 'hw_out',
                sends: [{ busId: 'cue-bus', level: 0.75, preFader: true }],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const vcaMutedTrack = {
                id: 'vca-muted-gtr',
                name: 'VCA Muted Guitar',
                kind: 'audio',
                disabled: false,
                muted: false,
                vcaGroupId: 'vca-1',
                outputId: 'hw_out',
                sends: [{ busId: 'cue-bus', level: 0.6, preFader: false }],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const cueBus = {
                id: 'cue-bus',
                name: 'Cue Bus',
                kind: 'bus',
                disabled: false,
                muted: true,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(
                createRenderContext([vca, mutedTrack, vcaMutedTrack, cueBus])
            );
            const contexts = primeStemRoutingRender();

            const rack = [
                {
                    id: 'aux-lfo',
                    name: 'Aux LFO',
                    trackId: 'muted-vox',
                    kind: 'lfo' as const,
                    config: {
                        kind: 'lfo' as const,
                        waveform: 'square' as const,
                        rate: 2,
                        sync: true,
                        phase: 0,
                        depth: 1,
                    },
                    mappings: [],
                    enabled: true,
                },
            ];
            await exportStems({ durationBeats: 4, modulators: rack });

            const busContext = contexts.find((entry) => entry.strips.has('cue-bus'));
            expect(busContext).toBeDefined();
            const busStripCalls = offlineRenderMocks.createOfflineTrackStrip.mock.calls.filter(
                (call) => call[0] === busContext!.ctx
            );
            expect(busStripCalls.find((call) => (call[1] as { id: string }).id === 'cue-bus')).toEqual([
                busContext!.ctx,
                cueBus,
                expect.objectContaining({ honorMuted: false }),
            ]);
            expect(busStripCalls.find((call) => (call[1] as { id: string }).id === 'muted-vox')).toEqual([
                busContext!.ctx,
                expect.objectContaining({ id: 'muted-vox', muted: true }),
                expect.objectContaining({ honorMuted: true }),
            ]);
            expect(busStripCalls.find((call) => (call[1] as { id: string }).id === 'vca-muted-gtr')).toEqual([
                busContext!.ctx,
                expect.objectContaining({ id: 'vca-muted-gtr', muted: true }),
                expect.objectContaining({ honorMuted: true }),
            ]);

            const mutedVoxStrip = busContext!.strips.get('muted-vox')!;
            const cueBusStrip = busContext!.strips.get('cue-bus')!;
            const preFaderSendGain = mutedVoxStrip.preFaderTap.connect.mock.calls[0]?.[0] as FakeGainNode;
            expect(preFaderSendGain.gain.value).toBe(0.75);
            const preFaderLeaf = preFaderSendGain.connect.mock.calls[0]?.[0] as FakeGainNode;
            expect(preFaderLeaf.connect).toHaveBeenCalledWith(cueBusStrip.inputNode, 0, 0);
            expect(mutedVoxStrip.outputNode.connect).not.toHaveBeenCalled();

            expect(offlineRenderMocks.scheduleTrackClips).toHaveBeenCalledWith(
                expect.objectContaining({
                    offlineCtx: busContext!.ctx,
                    track: expect.objectContaining({ id: 'muted-vox' }),
                    modulators: rack,
                })
            );
            const mutedVoxSchedule = offlineRenderMocks.scheduleTrackClips.mock.calls
                .map(
                    (call) =>
                        call[0] as {
                            offlineCtx: object;
                            track: { id: string };
                            trackPreFaderTap?: FakeGainNode;
                            honorMuted?: boolean;
                        }
                )
                .find((arg) => arg.offlineCtx === busContext!.ctx && arg.track.id === 'muted-vox');
            expect(mutedVoxSchedule?.trackPreFaderTap).toBe(mutedVoxStrip.preFaderTap);
            expect(mutedVoxSchedule?.honorMuted).toBe(true);
        });

        it('wires output-routed submix feeders into the bus stem while still exporting individual track stems', async () => {
            const trackA = {
                id: 'track-a',
                name: 'Track A',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'drums-bus',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const trackB = {
                id: 'track-b',
                name: 'Track B',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'drums-bus',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const drumsBus = {
                id: 'drums-bus',
                name: 'Drums Bus',
                kind: 'bus',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([trackA, trackB, drumsBus]));
            const contexts = primeStemRoutingRender();

            const stems = await exportStems(4);

            expect([...stems.keys()].sort()).toEqual(['drums-bus', 'track-a', 'track-b']);
            const busContext = contexts.find((entry) => entry.strips.has('drums-bus'));
            const busStrip = busContext!.strips.get('drums-bus')!;
            for (const feederId of ['track-a', 'track-b']) {
                const feederStrip = busContext!.strips.get(feederId)!;
                expect(reachesNode(feederStrip.outputNode, busStrip.inputNode)).toBe(true);
                expect(reachesNode(feederStrip.outputNode, busContext!.ctx.destination)).toBe(false);
            }
        });

        it('closes bus-to-bus output and send chains into the downstream bus stem', async () => {
            const trackA = {
                id: 'track-a',
                name: 'Track A',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'bus-1',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const bus1 = {
                id: 'bus-1',
                name: 'Bus 1',
                kind: 'bus',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [{ busId: 'bus-2', level: 0.5, preFader: false }],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const bus2 = {
                id: 'bus-2',
                name: 'Bus 2',
                kind: 'bus',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([trackA, bus1, bus2]));
            const contexts = primeStemRoutingRender();

            await exportStems(4);

            const bus2Context = contexts.find((entry) => entry.strips.has('bus-2'));
            expect([...bus2Context!.strips.keys()].sort()).toEqual(['bus-1', 'bus-2', 'track-a']);
            const trackAStrip = bus2Context!.strips.get('track-a')!;
            const bus1Strip = bus2Context!.strips.get('bus-1')!;
            const bus2Strip = bus2Context!.strips.get('bus-2')!;
            expect(reachesNode(trackAStrip.outputNode, bus1Strip.inputNode)).toBe(true);
            const bus1SendGain = bus1Strip.outputNode.connect.mock.calls[0]?.[0] as FakeGainNode | undefined;
            expect(bus1SendGain).toBeDefined();
            expect(bus1SendGain!.gain.value).toBe(0.5);
            expect(reachesNode(bus1SendGain!, bus2Strip.inputNode)).toBe(true);
            expect(reachesNode(trackAStrip.outputNode, bus2Context!.ctx.destination)).toBe(false);
            expect(reachesNode(bus1Strip.outputNode, bus2Context!.ctx.destination)).toBe(false);
        });

        it('applies asymmetric send route delay when rendering a bus stem with latent devices', async () => {
            const delaysByCtx = new WeakMap<
                object,
                Array<{ delayTime: { value: number }; connect: ReturnType<typeof vi.fn> }>
            >();
            const contextByObj = new WeakMap<object, FakeStemGraph>();
            const contexts: FakeStemGraph[] = [];
            const renderedFrameCounts: number[] = [];
            class StubAudioBuffer {
                readonly length: number;
                readonly sampleRate: number;
                readonly numberOfChannels: number;
                private readonly channels: Float32Array[];

                constructor({ length, sampleRate, numberOfChannels = 2 }: AudioBufferOptions) {
                    this.length = length;
                    this.sampleRate = sampleRate;
                    this.numberOfChannels = numberOfChannels;
                    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
                }

                getChannelData(channel: number) {
                    return this.channels[channel]!;
                }

                copyToChannel(source: Float32Array, channel: number) {
                    this.channels[channel]!.set(source);
                }
            }
            vi.stubGlobal('AudioBuffer', StubAudioBuffer);
            vi.stubGlobal(
                'OfflineAudioContext',
                vi.fn(function OfflineContext(_channels: number, length: number, sampleRate: number) {
                    renderedFrameCounts.push(length);
                    const ctxDelays: Array<{ delayTime: { value: number }; connect: ReturnType<typeof vi.fn> }> = [];
                    const ctx = {
                        sampleRate,
                        destination: { id: 'destination' },
                        createGain: () => makeGain(1),
                        createDelay: vi.fn(() => {
                            const node = { delayTime: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
                            ctxDelays.push(node);
                            return node;
                        }),
                    };
                    delaysByCtx.set(ctx, ctxDelays);
                    const graph: FakeStemGraph = { ctx, strips: new Map() };
                    contexts.push(graph);
                    contextByObj.set(ctx, graph);
                    return ctx;
                })
            );
            offlineRenderMocks.buildDeviceChain.mockResolvedValue([]);
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation((ctx: object, track: { id: string }) => {
                const strip = {
                    inputNode: makeGain(1),
                    preFaderTap: makeGain(1),
                    faderNode: makeGain(1),
                    postFaderGain: makeGain(1),
                    panNode: {},
                    outputNode: makeGain(1),
                    deviceEntries: [],
                };
                contextByObj.get(ctx)?.strips.set(track.id, strip);
                return Promise.resolve(strip);
            });
            offlineRenderMocks.renderWithTimeout.mockImplementation(() =>
                Promise.resolve(
                    new StubAudioBuffer({
                        length: renderedFrameCounts.at(-1)!,
                        numberOfChannels: 2,
                        sampleRate: 48_000,
                    })
                )
            );

            const sender = createTrack({
                id: 'sender',
                name: 'Sender',
                kind: 'audio',
                withoutDefaultDevice: true,
            });
            sender.sends = [
                { busId: 'fast-bus', level: 0.8, preFader: false },
                { busId: 'slow-bus', level: 0.8, preFader: false },
            ];
            const fastBus = createTrack({
                id: 'fast-bus',
                name: 'Fast Bus',
                kind: 'bus',
                withoutDefaultDevice: true,
            });
            const slowBus = createTrack({
                id: 'slow-bus',
                name: 'Slow Bus',
                kind: 'bus',
                withoutDefaultDevice: true,
            });
            slowBus.devices = [
                {
                    id: 'slow-comp',
                    name: 'Slow Comp',
                    type: 'builtin-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ];
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([sender, fastBus, slowBus]));
            trackStore.set({
                tracks: [sender, fastBus, slowBus],
                selectedTrackId: null,
                ghostClips: [],
            });

            try {
                await exportStems({ durationBeats: 4, sampleRate: 48_000 });
            } finally {
                trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            }

            const senderContext = contexts.find(
                (entry) => entry.strips.has('sender') && !entry.strips.has('fast-bus') && !entry.strips.has('slow-bus')
            )!;
            const fastBusContext = contexts.find((entry) => entry.strips.has('fast-bus'))!;
            const slowBusContext = contexts.find((entry) => entry.strips.has('slow-bus'))!;
            expect(fastBusContext.strips.has('sender')).toBe(true);
            expect(slowBusContext.strips.has('sender')).toBe(true);
            // sender stem: sender->hw_out output route delay = 288 frames (6 ms).
            // fast-bus stem: sender->fast-bus send route delay = 288 frames (6 ms); fast-bus->hw_out has 0 ms route delay.
            // slow-bus stem: sender->slow-bus send and slow-bus->hw_out both have 0 ms route delay.
            expect(delaysByCtx.get(senderContext.ctx)?.map((delay) => delay.delayTime.value)).toEqual([
                expect.closeTo(288 / 48_000, 10),
            ]);
            expect(delaysByCtx.get(fastBusContext.ctx)?.map((delay) => delay.delayTime.value)).toEqual([
                expect.closeTo(288 / 48_000, 10),
            ]);
            expect(delaysByCtx.get(slowBusContext.ctx)).toEqual([]);
        });

        it('wires sidechain keys on both a bus stem and an upstream feeder of that bus', async () => {
            const comp = (id: string) => ({ id, type: 'builtin-sidechain-compressor', bypassed: false });
            const busKey = {
                id: 'bus-key',
                name: 'Bus Key',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const feederKey = {
                id: 'feeder-key',
                name: 'Feeder Key',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const feeder = {
                id: 'feeder',
                name: 'Feeder',
                kind: 'audio',
                disabled: false,
                muted: false,
                outputId: 'fx-bus',
                sends: [],
                devices: [comp('comp-feeder')],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const fxBus = {
                id: 'fx-bus',
                name: 'FX Bus',
                kind: 'bus',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [comp('comp-bus')],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            offlineRenderMocks.sidechainStore.value = {
                routes: [
                    { sourceTrackId: 'bus-key', targetTrackId: 'fx-bus', targetDeviceId: 'comp-bus' },
                    { sourceTrackId: 'feeder-key', targetTrackId: 'feeder', targetDeviceId: 'comp-feeder' },
                ],
            };
            offlineRenderMocks.resolveRenderContext.mockReturnValue(
                createRenderContext([busKey, feederKey, feeder, fxBus])
            );
            const contexts = primeStemRoutingRender();

            await exportStems(4);

            const busContext = contexts.find((entry) => entry.strips.has('fx-bus'));
            expect([...busContext!.strips.keys()].sort()).toEqual(['bus-key', 'feeder', 'feeder-key', 'fx-bus']);
            const sidechainCall = offlineRenderMocks.connectOfflineSidechainRoutes.mock.calls
                .map(
                    (call) =>
                        call[0] as {
                            offlineCtx: object;
                            routes: Array<{ sourceTrackId: string; targetTrackId: string }>;
                        }
                )
                .find((arg) => arg.offlineCtx === busContext!.ctx);
            expect(
                sidechainCall?.routes.map((route) => `${route.sourceTrackId}>${route.targetTrackId}`).toSorted()
            ).toEqual(['bus-key>fx-bus', 'feeder-key>feeder']);
        });

        it('pulls in a feeder Toaster parent and wires pad routes when a pad child sends to a bus stem', async () => {
            const toasterParent = {
                id: 'toaster-parent',
                name: 'Drums',
                kind: 'folder',
                parentId: null,
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [{ id: 'toaster-1', type: 'toaster', bypassed: false }],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const snarePad = {
                id: 'snare-pad',
                name: 'Snare',
                kind: 'midi',
                parentId: 'toaster-parent',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [{ busId: 'snare-verb', level: 0.5, preFader: false }],
                devices: [],
                clips: [{ id: 'snare-clip', startBeat: 2, endBeat: 4 }],
                freezeState: { status: 'unfrozen' },
            };
            const kickPad = {
                id: 'kick-pad',
                name: 'Kick',
                kind: 'midi',
                parentId: 'toaster-parent',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [{ id: 'kick-clip', startBeat: 0, endBeat: 2 }],
                freezeState: { status: 'unfrozen' },
            };
            const hatPad = {
                id: 'hat-pad',
                name: 'Hat',
                kind: 'midi',
                parentId: 'toaster-parent',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [{ busId: 'snare-verb', level: 0.3, preFader: false }],
                devices: [],
                clips: [{ id: 'hat-clip', startBeat: 4, endBeat: 8 }],
                freezeState: { status: 'frozen', frozenBufferId: 'buf-hat' },
            };
            const snareVerb = {
                id: 'snare-verb',
                name: 'Snare Verb',
                kind: 'bus',
                parentId: null,
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const allTracks = [toasterParent, snarePad, kickPad, hatPad, snareVerb];
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(allTracks));
            const contexts = primeStemRoutingRender();
            const snapshots: Array<{
                tracks: unknown;
                stripIds: string[];
                deviceEntryTrackIds: string[];
            }> = [];
            offlineRenderMocks.connectOfflineToasterPadRoutes.mockImplementation(
                (arg: {
                    tracks: unknown;
                    trackStripsById: ReadonlyMap<string, unknown>;
                    deviceEntriesByTrack: ReadonlyMap<string, unknown>;
                }) => {
                    snapshots.push({
                        tracks: arg.tracks,
                        stripIds: [...arg.trackStripsById.keys()].sort(),
                        deviceEntryTrackIds: [...arg.deviceEntriesByTrack.keys()].sort(),
                    });
                }
            );

            try {
                await exportStems(4);
            } finally {
                offlineRenderMocks.connectOfflineToasterPadRoutes.mockReset();
            }

            const busContext = contexts.find((entry) => entry.strips.has('snare-verb'));
            expect([...busContext!.strips.keys()].sort()).toEqual([
                'hat-pad',
                'snare-pad',
                'snare-verb',
                'toaster-parent',
            ]);
            const busSnapshot = snapshots.find((entry) => entry.stripIds.includes('snare-verb'));
            expect(busSnapshot).toEqual({
                tracks: allTracks,
                stripIds: ['hat-pad', 'snare-pad', 'snare-verb', 'toaster-parent'],
                deviceEntryTrackIds: ['hat-pad', 'snare-pad', 'snare-verb', 'toaster-parent'],
            });

            const busSchedules = offlineRenderMocks.scheduleTrackClips.mock.calls
                .map(
                    (call) =>
                        call[0] as {
                            offlineCtx: object;
                            track: { id: string; clips: unknown[] };
                            allTracks?: Array<{ id: string; clips: unknown[] }>;
                        }
                )
                .filter((arg) => arg.offlineCtx === busContext!.ctx);
            const parentSchedule = busSchedules.find((arg) => arg.track.id === 'toaster-parent');
            expect(parentSchedule?.allTracks?.find((t) => t.id === 'kick-pad')?.clips).toEqual([]);
            expect(parentSchedule?.allTracks?.find((t) => t.id === 'hat-pad')?.clips).toEqual([]);
            expect(parentSchedule?.allTracks?.find((t) => t.id === 'snare-pad')?.clips).toEqual(snarePad.clips);

            const snareSchedule = busSchedules.find((arg) => arg.track.id === 'snare-pad');
            const hatSchedule = busSchedules.find((arg) => arg.track.id === 'hat-pad');
            expect(snareSchedule?.track.clips).toEqual(snarePad.clips);
            expect(hatSchedule?.track.clips).toEqual(hatPad.clips);
        });

        it('passes unstripped project tracks as allTracks for a frozen auxiliary Toaster parent', async () => {
            const frozenParent = {
                id: 'toaster-parent',
                name: 'Drums',
                kind: 'folder',
                parentId: null,
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [{ id: 'toaster-1', type: 'toaster', bypassed: false }],
                clips: [{ id: 'parent-clip', startBeat: 0, endBeat: 2 }],
                freezeState: { status: 'frozen', frozenBufferId: 'buf-parent' },
            };
            const snarePad = {
                id: 'snare-pad',
                name: 'Snare',
                kind: 'midi',
                parentId: 'toaster-parent',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [{ busId: 'snare-verb', level: 0.5, preFader: false }],
                devices: [],
                clips: [{ id: 'snare-clip', startBeat: 2, endBeat: 4 }],
                freezeState: { status: 'unfrozen' },
            };
            const kickPad = {
                id: 'kick-pad',
                name: 'Kick',
                kind: 'midi',
                parentId: 'toaster-parent',
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [{ id: 'kick-clip', startBeat: 4, endBeat: 8 }],
                freezeState: { status: 'unfrozen' },
            };
            const snareVerb = {
                id: 'snare-verb',
                name: 'Snare Verb',
                kind: 'bus',
                parentId: null,
                disabled: false,
                muted: false,
                outputId: 'hw_out',
                sends: [],
                devices: [],
                clips: [],
                freezeState: { status: 'unfrozen' },
            };
            const allTracks = [frozenParent, snarePad, kickPad, snareVerb];
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(allTracks));
            const contexts = primeStemRoutingRender();

            await exportStems(4);

            const busContext = contexts.find((entry) => entry.strips.has('snare-verb'));
            const busSchedules = offlineRenderMocks.scheduleTrackClips.mock.calls
                .map(
                    (call) =>
                        call[0] as {
                            offlineCtx: object;
                            track: { id: string };
                            allTracks?: Array<{ id: string; clips: unknown[] }>;
                        }
                )
                .filter((arg) => arg.offlineCtx === busContext!.ctx);
            const parentSchedule = busSchedules.find((arg) => arg.track.id === 'toaster-parent');
            expect(parentSchedule?.allTracks).toBe(allTracks);
            expect(parentSchedule?.allTracks?.find((t) => t.id === 'kick-pad')?.clips).toEqual(kickPad.clips);
        });

        it('adds dynamics warmup frames and schedules warmupDelaySeconds when only an auxiliary feeder carries a compressor', async () => {
            const sampleRate = 48_000;
            const contextLengthsByObj = new WeakMap<object, number>();
            const contextByObj = new WeakMap<object, FakeStemGraph>();
            const contexts: FakeStemGraph[] = [];
            class StubAudioBuffer {
                readonly length: number;
                readonly sampleRate: number;
                readonly numberOfChannels: number;
                private readonly channels: Float32Array[];

                constructor({ length, sampleRate: rate, numberOfChannels = 2 }: AudioBufferOptions) {
                    this.length = length;
                    this.sampleRate = rate;
                    this.numberOfChannels = numberOfChannels;
                    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
                }

                getChannelData(channel: number) {
                    return this.channels[channel]!;
                }

                copyToChannel(source: Float32Array, channel: number) {
                    this.channels[channel]!.set(source);
                }
            }
            vi.stubGlobal('AudioBuffer', StubAudioBuffer);
            vi.stubGlobal(
                'OfflineAudioContext',
                vi.fn(function OfflineContext(_channels: number, length: number, rate: number) {
                    const ctx = {
                        sampleRate: rate,
                        destination: { id: 'destination' },
                        createGain: () => makeGain(1),
                    };
                    contextLengthsByObj.set(ctx, length);
                    const graph: FakeStemGraph = { ctx, strips: new Map() };
                    contexts.push(graph);
                    contextByObj.set(ctx, graph);
                    return ctx;
                })
            );
            offlineRenderMocks.buildDeviceChain.mockResolvedValue([]);
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation((ctx: object, track: { id: string }) => {
                const strip = {
                    inputNode: makeGain(1),
                    preFaderTap: makeGain(1),
                    faderNode: makeGain(1),
                    postFaderGain: makeGain(1),
                    panNode: {},
                    outputNode: makeGain(1),
                    deviceEntries: [],
                };
                contextByObj.get(ctx)?.strips.set(track.id, strip);
                return Promise.resolve(strip);
            });
            offlineRenderMocks.renderWithTimeout.mockImplementation(() => {
                const lastCtx = contexts.at(-1)!.ctx;
                return Promise.resolve(
                    new StubAudioBuffer({
                        length: contextLengthsByObj.get(lastCtx)!,
                        numberOfChannels: 2,
                        sampleRate,
                    })
                );
            });

            const feeder = createTrack({
                id: 'comp-feeder',
                name: 'Comp Feeder',
                kind: 'audio',
                withoutDefaultDevice: true,
            });
            feeder.sends = [{ busId: 'dry-bus', level: 0.7, preFader: false }];
            feeder.devices = [
                {
                    id: 'feeder-comp',
                    name: 'Feeder Comp',
                    type: 'builtin-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ];
            const dryBus = createTrack({
                id: 'dry-bus',
                name: 'Dry Bus',
                kind: 'bus',
                withoutDefaultDevice: true,
            });
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([feeder, dryBus]));
            trackStore.set({ tracks: [feeder, dryBus], selectedTrackId: null, ghostClips: [] });

            try {
                await exportStems({ durationBeats: 4, sampleRate });
            } finally {
                trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            }

            const busContext = contexts.find((entry) => entry.strips.has('dry-bus'))!;
            const expectedWarmupFrames = Math.round(0.1 * sampleRate);
            expect(contextLengthsByObj.get(busContext.ctx)).toBeGreaterThanOrEqual(sampleRate + expectedWarmupFrames);

            const busSchedules = offlineRenderMocks.scheduleTrackClips.mock.calls
                .map((call) => call[0] as { offlineCtx: object; track: { id: string }; warmupDelaySeconds?: number })
                .filter((arg) => arg.offlineCtx === busContext.ctx);
            expect(busSchedules.find((arg) => arg.track.id === 'dry-bus')?.warmupDelaySeconds).toBe(0.1);
            expect(busSchedules.find((arg) => arg.track.id === 'comp-feeder')?.warmupDelaySeconds).toBe(0.1);
        });
    });
});

// Option-parsing branches (object form vs number form), validation throws,
// the missing-projection guard, progress callbacks, and the cancel path.
describe('exportStems — option parsing, validation & control flow', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        // A row that fails while holding the lock must not fail every row after it.
        exportCancellationState.renderLock = null;
        exportCancellationState.queuedMusicianExport = null;
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext(null));
        registeredParameterChase.fill(() => []);
        configureOfflineMidiEventProjection({
            createProjector:
                () =>
                ({ events }) =>
                    events,
            selectProbability: () => true,
            createChordPitchProjector:
                () =>
                ({ pitch }) =>
                    pitch,
            evaluateAutomationValue: () => null,
        });
        configureOfflinePpqEndpointProjection({
            resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            project: ({ startPpq, endPpq, sampleRate }) => ({
                startSamples: startPpq * sampleRate,
                endSamples: endPpq * sampleRate,
                durationSamples: (endPpq - startPpq) * sampleRate,
                startSeconds: startPpq,
                endSeconds: endPpq,
                durationSeconds: endPpq - startPpq,
            }),
        });
    });

    it('throws on invalid (non-positive) duration beats', async () => {
        await expect(exportStems(0)).rejects.toThrow(/Invalid export duration/);
        await expect(exportStems(-4)).rejects.toThrow(/Invalid export duration/);
        await expect(exportStems(Number.NaN)).rejects.toThrow(/Invalid export duration/);
    });

    it.each(['agent-measurement', 'agent-section-render'] as const)(
        'stops an agent render (%s) holding the render lock and takes the lock after its release (#4768, #5036)',
        async (holder) => {
            let releaseAgentRender: () => void = () => undefined;
            const stopAgentRender = vi.fn(() => queueMicrotask(releaseAgentRender));
            releaseAgentRender = acquireRenderLock(holder, stopAgentRender);

            // Reaching the duration check means the export got past lock admission.
            await expect(exportStems(0)).rejects.toThrow(/Invalid export duration/);

            expect(stopAgentRender).toHaveBeenCalledTimes(1);
            expect(isExportActive()).toBe(false);
            acquireRenderLock('musician-export')();
        }
    );

    it('still refuses a stem export while another musician export holds the lock', async () => {
        const release = acquireRenderLock('musician-export');

        await expect(exportStems(4)).rejects.toThrow(
            'An export is already in progress. Cancel the current export before starting a new one.'
        );

        release();
    });

    it('parses the OfflineRenderOptions object form (sampleRate, startBeat, tailSeconds, callbacks)', async () => {
        const onProgress = vi.fn();
        const onWarning = vi.fn();
        // Empty tracks → returns early after parsing; the bounded request still
        // resolves from timeline zero so any real stem would receive history.
        const stems = await exportStems({
            durationBeats: 8,
            sampleRate: 48_000,
            startBeat: 2,
            tailSeconds: 1.5,
            onProgress,
            onWarning,
        });

        expect(stems.size).toBe(0);
        expect(offlineRenderMocks.resolveRenderContext).toHaveBeenCalledWith(
            expect.objectContaining({
                durationBeats: 10,
                sampleRate: 48_000,
                startBeat: 0,
                tailSeconds: 1.5,
            })
        );
        // Empty-tracks early-return calls onProgress(1).
        expect(onProgress).toHaveBeenCalledWith(1);
    });

    it('parses the number form with an explicit sampleRate override', async () => {
        await exportStems(4, 96_000);

        expect(offlineRenderMocks.resolveRenderContext).toHaveBeenCalledWith(
            expect.objectContaining({ durationBeats: 4, sampleRate: 96_000, startBeat: 0, tailSeconds: 0 })
        );
    });

    it('throws when offline musical projection is not configured', async () => {
        // Provide a context with tracks but null out the projection functions.
        const ctx = createRenderContext([{ id: 't1', kind: 'midi', disabled: false, devices: [] }]);
        (ctx as { projectMidiEvents: unknown }).projectMidiEvents = null;
        offlineRenderMocks.resolveRenderContext.mockReturnValue(ctx);

        await expect(exportStems(4)).rejects.toThrow('Offline musical projection is not configured');
    });

    it('skips the progress interval when onProgress is not provided (no-op timer path)', async () => {
        const track = { id: 't1', kind: 'midi', disabled: false, devices: [] };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([track]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        offlineRenderMocks.renderWithTimeout.mockResolvedValue({ id: 'stem' });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
        await exportStems(4); // no onProgress → stemTimer stays null

        // setInterval was never called for the stem progress simulator.
        expect(setIntervalSpy).not.toHaveBeenCalled();
        setIntervalSpy.mockRestore();
        vi.unstubAllGlobals();
    });

    it('runs the progress-easing interval and clears it after render when onProgress is set', async () => {
        vi.useFakeTimers();
        const track = { id: 't1', kind: 'midi', disabled: false, devices: [] };
        offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([track]));
        offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
            inputNode: {},
            faderNode: {},
            panNode: {},
            outputNode: { connect: vi.fn() },
            deviceEntries: [],
        });
        // Defer the render resolution so the interval ticks at least once.
        let resolveRender!: (v: unknown) => void;
        offlineRenderMocks.renderWithTimeout.mockReturnValue(
            new Promise((resolve) => {
                resolveRender = resolve;
            })
        );
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        const onProgress = vi.fn();
        const exportPromise = exportStems({ durationBeats: 4, onProgress });

        // Let the scheduling pass + interval registration settle, then tick
        // the interval so the progress-easing callback (lines 203-204) runs.
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(150); // > 100ms interval cadence

        // Resolve the render; the finally clears the interval (line 211).
        resolveRender({ id: 'stem' });
        await exportPromise;

        // The easing callback emitted intermediate progress values.
        expect(onProgress).toHaveBeenCalled();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    // The render pool used to hand every task's rejection straight to the
    // enclosing promise's `reject`, so one unrenderable track discarded every
    // stem that had already rendered — including stems from tracks that had
    // nothing to do with the failure. A stem set is per-track by construction;
    // a per-track failure has to stay per-track.
    describe('one failing stem does not discard the rest', () => {
        const stemTrack = (id: string) => ({ id, kind: 'midi', disabled: false, muted: false, devices: [] });

        function primeStemPool(failingTrackId: string): void {
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation((_ctx: unknown, track: { id: string }) => {
                if (track.id === failingTrackId) {
                    return Promise.reject(
                        new Error(`Track "${track.id}" uses the device "crust", which this build cannot render`)
                    );
                }
                return Promise.resolve({
                    inputNode: {},
                    faderNode: {},
                    panNode: {},
                    outputNode: { connect: vi.fn() },
                    deviceEntries: [],
                });
            });
            offlineRenderMocks.renderWithTimeout.mockImplementation(() => Promise.resolve({ id: 'buffer' }));
            vi.stubGlobal(
                'OfflineAudioContext',
                vi.fn(function OfflineContext() {
                    return {
                        destination: {},
                        createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                    };
                })
            );
        }

        it('delivers the stems that rendered and names the track that failed', async () => {
            const onWarning = vi.fn();
            offlineRenderMocks.resolveRenderContext.mockReturnValue(
                createRenderContext([stemTrack('keys'), stemTrack('broken'), stemTrack('bass')])
            );
            primeStemPool('broken');

            const stems = await exportStems({ durationBeats: 4, onWarning });

            expect([...stems.keys()].sort()).toEqual(['bass', 'keys']);
            const warnings = onWarning.mock.calls.map((call) => String(call[0])).join('\n');
            expect(warnings).toContain('broken');
            vi.unstubAllGlobals();
        });

        it.each([
            'faust-device',
            'offline-grinder-setup',
            'offline-device-latency-mismatch',
            'offline-compensated-device-dropped',
        ] as const)('refuses the complete stem set for %s', async (failureKind) => {
            offlineRenderMocks.resolveRenderContext.mockReturnValue(
                createRenderContext([stemTrack('keys'), stemTrack('broken'), stemTrack('bass')])
            );
            primeStemPool('broken');
            const construct = offlineRenderMocks.createOfflineTrackStrip.getMockImplementation()!;
            const destroy = vi.fn();
            const failure = createAppError('Export', 'Track "broken" could not render "Tape Delay"', {
                failureKind,
            });
            offlineRenderMocks.createOfflineTrackStrip.mockImplementation(
                async (ctx: unknown, track: { id: string }) => {
                    if (track.id === 'broken') {
                        throw failure;
                    }
                    const strip = await construct(ctx, track);
                    return {
                        ...strip,
                        deviceEntries: [{ deviceId: track.id, deviceType: 'faust-ok', strategy: { destroy } }],
                    };
                }
            );
            try {
                await expect(exportStems(4)).rejects.toBe(failure);
                expect(destroy).toHaveBeenCalledTimes(1);
                expect(isExportActive()).toBe(false);
            } finally {
                vi.unstubAllGlobals();
            }
        });

        // Delivering an empty set silently would repeat the defect this branch
        // exists to stop: a dialog reporting success over a file that contains
        // nothing the session plays.
        it('fails the export when every stem failed, rather than returning nothing', async () => {
            const onWarning = vi.fn();
            offlineRenderMocks.resolveRenderContext.mockReturnValue(createRenderContext([stemTrack('broken')]));
            primeStemPool('broken');

            await expect(exportStems({ durationBeats: 4, onWarning })).rejects.toMatchObject({ _tag: 'Export' });
            vi.unstubAllGlobals();
        });
    });

    // The export's finally lowers the shared flag the moment the pool rejects. Stems still rendering
    // read their next checkpoint after that, so only the stem set's own scope signal can stop them.
    it('stops the sole in-flight stem at its checkpoint and admits no waiting stem after cancellation', async () => {
        const stemTrack = (id: string) => ({ id, kind: 'midi', disabled: false, muted: false, devices: [] });
        offlineRenderMocks.resolveRenderContext.mockReturnValue({
            ...createRenderContext([stemTrack('bass'), stemTrack('keys'), stemTrack('lead')]),
            durationSeconds: 1.5,
        });
        offlineRenderMocks.createOfflineTrackStrip.mockImplementation(() =>
            Promise.resolve({
                inputNode: {},
                faderNode: {},
                panNode: {},
                outputNode: { connect: vi.fn() },
                deviceEntries: [],
            })
        );
        const contexts: FakeStemContext[] = [];
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                const context = createFakeStemContext();
                contexts.push(context);
                return context;
            })
        );
        // Two stems render at once; the third waits for one of them to settle.
        vi.stubGlobal('navigator', { hardwareConcurrency: 2 });

        try {
            const onProgress = vi.fn();
            const outcome = exportStems({ durationBeats: 4, onProgress }).then(
                () => null,
                (error: unknown) => error
            );
            await vi.waitFor(() => {
                expect(contexts).toHaveLength(1);
                expect(contexts.every((context) => context.suspend.mock.calls.length > 0)).toBe(true);
            });

            cancelExport();
            contexts[0]!.reachCheckpoint();
            expect(await outcome).toMatchObject({ message: 'Export cancelled' });
            // The state this defect needs: the export settled, so the shared flag is down again.
            expect(exportCancellationState.cancelFlag).toBe(false);
            const progressReportsAtCancel = onProgress.mock.calls.length;

            expect(contexts[0]!.close).toHaveBeenCalledTimes(1);
            expect(contexts[0]!.resume).not.toHaveBeenCalled();
            // No waiting stem starts after the cancellation scope has settled.
            expect(contexts).toHaveLength(1);
            expect(onProgress).toHaveBeenCalledTimes(progressReportsAtCancel);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    // A stem that was already past its last checkpoint when Cancel arrived finishes on its own. Its
    // settling is what asks the pool for the next stem, and by then the shared flag is down.
    it('starts no further stem when a stem past its checkpoint finishes after the cancelled export settled', async () => {
        const stemTrack = (id: string) => ({ id, kind: 'midi', disabled: false, muted: false, devices: [] });
        offlineRenderMocks.resolveRenderContext.mockReturnValue({
            ...createRenderContext([stemTrack('bass'), stemTrack('keys'), stemTrack('lead')]),
            durationSeconds: 1.5,
        });
        offlineRenderMocks.createOfflineTrackStrip.mockImplementation(() =>
            Promise.resolve({
                inputNode: {},
                faderNode: {},
                panNode: {},
                outputNode: { connect: vi.fn() },
                deviceEntries: [],
            })
        );
        const contexts: FakeStemContext[] = [];
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                const context = createFakeStemContext(false);
                contexts.push(context);
                return context;
            })
        );
        vi.stubGlobal('navigator', { hardwareConcurrency: 2 });

        try {
            const outcome = exportStems({ durationBeats: 4 }).then(
                () => null,
                (error: unknown) => error
            );
            await vi.waitFor(() => {
                expect(contexts).toHaveLength(1);
                expect(contexts.every((context) => context.suspend.mock.calls.length > 0)).toBe(true);
            });

            // Stem two clears its checkpoint while the export is still live, then Cancel arrives.
            contexts[0]!.reachCheckpoint();
            await vi.waitFor(() => {
                expect(contexts[0]!.resume).toHaveBeenCalledTimes(1);
            });
            cancelExport();
            contexts[0]!.finishRender();
            expect(await outcome).toMatchObject({ message: 'Export cancelled' });
            expect(exportCancellationState.cancelFlag).toBe(false);

            expect(contexts).toHaveLength(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('rejects when a cancel is requested before the render pool starts', async () => {
        const track = { id: 't1', kind: 'midi', disabled: false, devices: [] };
        // resolveRenderContext runs after the export began its cancellation
        // scope, so setting the flag here as a side effect of resolving the
        // context makes the pool's isCancelRequested() guard observe true.
        offlineRenderMocks.resolveRenderContext.mockImplementation(() => {
            exportCancellationState.cancelFlag = true;
            return createRenderContext([track]);
        });
        vi.stubGlobal(
            'OfflineAudioContext',
            vi.fn(function OfflineContext() {
                return {
                    destination: {},
                    createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                };
            })
        );

        await expect(exportStems(4)).rejects.toThrow('Export cancelled');

        // A settled export lowers the flag it was cancelled under (#4782); the
        // manual reset this used to need would hide a regression.
        expect(exportCancellationState.cancelFlag).toBe(false);

        vi.unstubAllGlobals();
    });

    // A region that starts after beat 0 renders from timeline zero and each stem is cropped to the
    // region afterwards. Every sample of the rendered stem holds its own frame index, so the crop's
    // first and last samples show which rendered frames the stem kept.
    describe('a region that starts after beat 0', () => {
        // The Nebula Drift demo's clock: 76 BPM, a ramp to 78 BPM from beat 148 and back from beat 232.
        const nebulaDriftTempoMap = [
            { id: 'open', beat: 0, tempo: 76, curve: 'instant' as const },
            { id: 'peak', beat: 148, tempo: 78, curve: 'linear' as const },
            { id: 'breakdown', beat: 232, tempo: 76, curve: 'linear' as const },
        ];
        const region = { startBeat: 165, durationBeats: 39, tailSeconds: 2, sampleRate: 44_100 };
        const stemTrack = { id: 'keys', kind: 'midi', disabled: false, muted: false, devices: [] };

        class FrameIndexBuffer {
            readonly length: number;
            readonly sampleRate: number;
            readonly numberOfChannels: number;
            private readonly channels: Float64Array[];

            constructor({ length, sampleRate, numberOfChannels }: AudioBufferOptions) {
                this.length = length;
                this.sampleRate = sampleRate;
                this.numberOfChannels = numberOfChannels ?? 1;
                // Float64 holds every frame index of a long timeline exactly.
                this.channels = Array.from({ length: this.numberOfChannels }, () =>
                    Float64Array.from({ length }, (_, frame) => frame)
                );
            }

            getChannelData(channel: number) {
                return this.channels[channel]!;
            }

            copyToChannel(source: Float64Array, channel: number) {
                this.channels[channel]!.set(source);
            }
        }

        /** Frames each stem context was sized to render, in construction order. */
        let renderedFrameCounts: number[];

        beforeEach(async () => {
            const { resolveRenderContext } = await vi.importActual<
                typeof import('../offlineRender/resolveRenderContext')
            >('../offlineRender/resolveRenderContext');
            restoreTransportSnapshot({ tempo: 76 });
            restoreTimelineMapSnapshot({ tempoMap: { changes: nebulaDriftTempoMap } });
            configureOfflinePpqEndpointProjection({
                project: projectPpqEndpoints,
                resolveTempoAtBeat: ({ defaultTempo: tempo }) => tempo,
            });
            // The real resolver measures the render; only the project it reads is this spec's.
            offlineRenderMocks.resolveRenderContext.mockImplementation((input: { durationBeats: number }) => {
                const measured = resolveRenderContext(input);
                return {
                    ...createRenderContext([stemTrack]),
                    defaultTempo: measured.defaultTempo,
                    changes: measured.changes,
                    startBeat: measured.startBeat,
                    durationSeconds: measured.durationSeconds,
                    tailSeconds: measured.tailSeconds,
                    projectPpqEndpoints: measured.projectPpqEndpoints,
                };
            });
            offlineRenderMocks.createOfflineTrackStrip.mockResolvedValue({
                inputNode: {},
                faderNode: {},
                panNode: {},
                outputNode: { connect: vi.fn() },
                deviceEntries: [],
            });
            renderedFrameCounts = [];
            vi.stubGlobal(
                'OfflineAudioContext',
                vi.fn(function OfflineContext(_channels: number, frameCount: number) {
                    renderedFrameCounts.push(frameCount);
                    return {
                        destination: {},
                        createGain: () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }),
                    };
                })
            );
            vi.stubGlobal('AudioBuffer', FrameIndexBuffer);
            offlineRenderMocks.renderWithTimeout.mockImplementation(() =>
                Promise.resolve(
                    new AudioBuffer({
                        length: renderedFrameCounts.at(-1)!,
                        numberOfChannels: 2,
                        sampleRate: region.sampleRate,
                    })
                )
            );
        });

        afterEach(() => {
            vi.unstubAllGlobals();
            restoreTransportSnapshot({ tempo: 120 });
            restoreTimelineMapSnapshot({ tempoMap: { changes: [] } });
        });

        /** The region's first frame on the absolute timeline grid the tempo map projects. */
        function regionStartFrame() {
            return projectPpqEndpoints({
                startPpq: 0,
                endPpq: region.startBeat,
                defaultTempo: 76,
                sampleRate: region.sampleRate,
                changes: nebulaDriftTempoMap,
            }).endSamples;
        }

        it('keeps each collected stem from the region start through the tail', async () => {
            const stems = await exportStems(region);

            const stem = stems.get(stemTrack.id)!;
            const renderedFrameCount = renderedFrameCounts[0]!;
            // Beats 165-204 and the 2 s tail, as long as the region rendered on its own.
            expect(stem.length).toBe(1_426_122);
            for (const channel of [0, 1]) {
                const samples = stem.getChannelData(channel);
                expect(samples[0]).toBe(regionStartFrame());
                expect(samples[stem.length - 1]).toBe(renderedFrameCount - 1);
            }
        });

        it('announces the delivered stem shape and renders nothing when the plan is refused', async () => {
            const onStemPlan = vi.fn(async () => {
                await Promise.resolve();
                throw new Error('No room for these stems.');
            });

            await expect(exportStems({ ...region, onStemPlan })).rejects.toThrow('No room for these stems.');

            expect(onStemPlan).toHaveBeenCalledWith([stemTrack.id], { frameCount: 1_426_122, channelCount: 2 });
            expect(renderedFrameCounts).toEqual([]);
        });

        it('lends each streamed stem the same window, from the region start through the tail', async () => {
            const lent: { length: number; first: number[]; last: number[] }[] = [];
            const onStem = vi.fn(
                (_trackId: string, source: Pick<AudioBuffer, 'length' | 'numberOfChannels' | 'getChannelData'>) => {
                    const channels = [0, 1].map((channel) => source.getChannelData(channel));
                    lent.push({
                        length: source.length,
                        first: channels.map((samples) => samples[0]!),
                        last: channels.map((samples) => samples[source.length - 1]!),
                    });
                    return Promise.resolve();
                }
            );

            await exportStems({ ...region, onStem });

            const renderedFrameCount = renderedFrameCounts[0]!;
            expect(lent).toEqual([
                {
                    length: 1_426_122,
                    first: [regionStartFrame(), regionStartFrame()],
                    last: [renderedFrameCount - 1, renderedFrameCount - 1],
                },
            ]);
        });

        describe('with latency compensation', () => {
            // A strip whose device measures 250 ms sets the session depth. `keys` plays straight to the output,
            // so it is held back 250 ms; `bassline` feeds a bus that adds 100 ms, so it is held back 150.
            const bassline = { ...stemTrack, id: 'bassline' };
            // Field-identical replica of Arrangement's track fixture: foreign fixtures have no compliant
            // cross-module path.
            const storeTrack = (id: string, outputId: string, devices: Device[]): Track => ({
                id,
                name: id,
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 1,
                pan: 0,
                color: '#ff0000',
                clips: [],
                devices,
                sends: [],
                frozen: false,
                freezeState: { status: 'unfrozen' },
                parentId: null,
                collapsed: false,
                inputMonitoring: 'auto',
                hidden: false,
                disabled: false,
                height: 80,
                outputId,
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
                midiFx: [],
            });
            const latentDevice = (id: string, type: string): Device => ({
                id,
                name: id,
                type,
                bypassed: false,
                parameterValues: {},
            });

            beforeEach(() => {
                measuredLatencySeconds.set('knead', 0.25);
                measuredLatencySeconds.set('grinder', 0.1);
                // Stale live reports, which no render reads.
                reportLatency('deepest-device', 40);
                reportLatency('bus-device', 40);
                trackStore.set({
                    tracks: [
                        storeTrack('keys', 'hw_out', []),
                        storeTrack('bassline', 'bus', []),
                        storeTrack('bus', 'hw_out', [latentDevice('bus-device', 'grinder')]),
                        storeTrack('deepest', 'hw_out', [latentDevice('deepest-device', 'knead')]),
                    ],
                    selectedTrackId: null,
                    ghostClips: [],
                });
                const resolveWithRegion = offlineRenderMocks.resolveRenderContext.getMockImplementation()!;
                offlineRenderMocks.resolveRenderContext.mockImplementation((input: { durationBeats: number }) => ({
                    ...resolveWithRegion(input),
                    tracks: { selectedTrackId: null, tracks: [stemTrack, bassline] },
                }));
            });

            afterEach(() => {
                clearAllReportedLatency();
                measuredLatencySeconds.clear();
                trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            });

            it('prints the delayed content in full and puts each stem back on the timeline at its own delay', async () => {
                const stems = await exportStems(region);

                const baseFrameCount = regionStartFrame() + 1_426_122;
                const keysShift = Math.round(0.25 * region.sampleRate);
                const basslineShift = Math.round(0.15 * region.sampleRate);
                // Each stem renders as far past its end as its own delay, so nothing in its last window is cut.
                expect(renderedFrameCounts).toEqual([baseFrameCount + keysShift, baseFrameCount + basslineShift]);
                for (const [trackId, shift] of [
                    ['keys', keysShift],
                    ['bassline', basslineShift],
                ] as const) {
                    const stem = stems.get(trackId)!;
                    // The length the region asks for, its first frame the region start, and the last frame
                    // the render's last: the content the delay pushed past the end is inside.
                    expect(stem.length).toBe(1_426_122);
                    for (const channel of [0, 1]) {
                        const samples = stem.getChannelData(channel);
                        expect(samples[0]).toBe(regionStartFrame() + shift);
                        expect(samples[stem.length - 1]).toBe(baseFrameCount + shift - 1);
                    }
                }
            });

            it('schedules every stem with the figures its devices resolve to, never the stale live reports', async () => {
                await exportStems(region);

                const scheduled = offlineRenderMocks.scheduleTrackClips.mock.calls.map(
                    (call: unknown[]) =>
                        (call[0] as { latency?: { deviceLatencyMs: ReadonlyMap<string, number> } }).latency
                );
                expect(scheduled).toHaveLength(2);
                for (const latency of scheduled) {
                    expect(latency?.deviceLatencyMs.get('deepest-device')).toBeCloseTo(250, 9);
                    expect(latency?.deviceLatencyMs.get('bus-device')).toBeCloseTo(100, 9);
                }
            });

            it('crops a streamed stem by its own delay too', async () => {
                const firstFrames = new Map<string, number>();
                const onStem = vi.fn((trackId: string, source: Pick<AudioBuffer, 'length' | 'getChannelData'>) => {
                    firstFrames.set(trackId, source.getChannelData(0)[0]!);
                    return Promise.resolve();
                });

                await exportStems({ ...region, onStem });

                expect(firstFrames).toEqual(
                    new Map([
                        ['keys', regionStartFrame() + Math.round(0.25 * region.sampleRate)],
                        ['bassline', regionStartFrame() + Math.round(0.15 * region.sampleRate)],
                    ])
                );
            });

            it('connects a stem with an asymmetric latent send through a 288-frame DelayNode and allocates none for equal routes', async () => {
                const delays: Array<{ delayTime: { value: number }; connect: ReturnType<typeof vi.fn> }> = [];
                const OriginalOffline = globalThis.OfflineAudioContext;
                const DelayTrackingOffline = vi.fn(function DelayTrackingOfflineContext(
                    channels: number,
                    length: number,
                    sampleRate: number
                ) {
                    const base = new OriginalOffline(channels, length, sampleRate);
                    return Object.assign(base, {
                        sampleRate,
                        createDelay: vi.fn(() => {
                            const node = { delayTime: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
                            delays.push(node);
                            return node;
                        }),
                    });
                });
                vi.stubGlobal('OfflineAudioContext', DelayTrackingOffline);
                trackStore.set({
                    tracks: [
                        {
                            ...storeTrack('keys', 'hw_out', []),
                            sends: [{ busId: 'fx-bus', level: 1, preFader: false }],
                        },
                        storeTrack('bassline', 'hw_out', []),
                        storeTrack('fx-bus', 'hw_out', [latentDevice('bus-comp', 'builtin-compressor')]),
                    ],
                    selectedTrackId: null,
                    ghostClips: [],
                });

                await exportStems({ ...region, sampleRate: 48_000 });

                expect(delays).toHaveLength(1);
                expect(delays[0]!.delayTime.value).toBeCloseTo(288 / 48_000, 10);
            });
        });
    });
});
