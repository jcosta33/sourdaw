import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { isAppError } from '#/infra/errors/isAppError';
import { type Device, type Track } from '#/modules/Arrangement/stores';
import { createTrack as createBaseTrack } from '#/modules/Arrangement/useCases';
import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { defaultSidechainStoreState, sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

const runtimeMocks = vi.hoisted(() => ({
    availability: {
        available: false,
        reason: 'not configured',
        runtime: 'desktop',
    } as unknown,
    onDesktopRuntime: true,
}));

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: () => Promise.resolve(runtimeMocks.availability as NativeGraphAvailability),
}));

vi.mock('../../../repositories/deviceStrategy/isDesktopExternalPluginRuntime', () => ({
    isDesktopExternalPluginRuntime: () => runtimeMocks.onDesktopRuntime,
}));

import { type AudioGraphCommand } from '../../../models/AudioGraphBackend';
import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import {
    type MapGraphBatchInput,
    type NativeGraphTransport,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { type NativeGraphAvailability } from '../../../repositories/nativeGraph/probeNativeGraphTransport';
import { type NativeGraphWireCommand } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { serializeAudioGraphCommandBatch } from '../../../repositories/nativeGraph/serializeAudioGraphCommandBatch';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflineMidiEventProjection } from '../../configureOfflineMidiEventProjection';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { configureOfflineYeastMidiProcessing } from '../../configureOfflineYeastMidiProcessing';
import { buildNativeOfflineGraphCommands } from '../buildNativeOfflineGraphCommands';
import { buildNativeSubgraphGraphCommands } from '../buildNativeSubgraphGraphCommands';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { createWebAudioOfflineBackend } from '../createWebAudioOfflineBackend';
import { describeUnsupportedOfflineCommand } from '../describeUnsupportedOfflineCommand';
import { type OfflineRenderProjectSource, type OfflineRenderRuntimeSource } from '../OfflineRenderSource';
import { renderOfflineWithNativeEngine } from '../renderOfflineWithNativeEngine';
import { resolveOfflineMixPlan } from '../resolveOfflineMixPlan';
import { type SavedOfflineDetectorRoute } from '../resolveSavedOfflineDetectorRoute';
import { tryNativeOfflineRender } from '../tryNativeOfflineRender';

type SavedClapDetectorRoute = NonNullable<OfflineRenderProjectSource['clapDetectorRoute']>;
type SavedVst3DetectorRoute = NonNullable<OfflineRenderProjectSource['vst3DetectorRoute']>;

registerDeviceEnginePorts();

const INCARNATION = '11111111-1111-4111-8111-111111111111:3';

class StubAudioBuffer {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    readonly duration: number;
    private readonly channels: Float32Array<ArrayBuffer>[];
    constructor(opts: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = opts.length;
        this.numberOfChannels = opts.numberOfChannels;
        this.sampleRate = opts.sampleRate;
        this.duration = opts.length / opts.sampleRate;
        this.channels = Array.from({ length: opts.numberOfChannels }, () => new Float32Array(opts.length));
    }
    getChannelData = (channel: number) => this.channels[channel]!;
    copyToChannel = (source: Float32Array<ArrayBuffer>, channel: number) => this.channels[channel]!.set(source);
}

function createTrack(overrides?: Partial<Track>): Track {
    return { ...createBaseTrack({ id: 'track-1', name: 'Track 1', kind: 'audio' }), ...overrides };
}

function hostedDetectorDevice(overrides?: Partial<Device>): Device {
    return {
        id: 'dev-comp',
        name: 'Hosted Comp',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'plugin-clap-comp',
        externalInstanceId: 'inst-clap-1',
        ...overrides,
    };
}

const CLAP_ROUTE: SavedClapDetectorRoute = {
    id: 'route-clap',
    sourceTrackId: 'key-track',
    targetTrackId: 'target-track',
    targetDeviceId: 'dev-comp',
    clapDetector: {
        pluginId: 'plugin-clap-comp',
        descriptorId: 'com.vendor.clap-comp',
        sourceChannel: 'left',
        portId: 2,
    },
};

const VST3_ROUTE: SavedVst3DetectorRoute = {
    id: 'route-vst3',
    sourceTrackId: 'key-track',
    targetTrackId: 'target-track',
    targetDeviceId: 'dev-comp',
    vst3Detector: {
        pluginId: 'plugin-vst3-comp',
        descriptorId: '0123456789ABCDEF0123456789ABCDEF',
        sourceChannel: 'right',
        portName: 'Sidechain In',
    },
};

function createProject(
    tracks: Track[],
    detector: { clapDetectorRoute?: SavedClapDetectorRoute; vst3DetectorRoute?: SavedVst3DetectorRoute } = {}
): OfflineRenderProjectSource {
    const project: OfflineRenderProjectSource = {
        tracks: { tracks, selectedTrackId: null, ghostClips: [] },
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
    if (detector.clapDetectorRoute) {
        project.clapDetectorRoute = detector.clapDetectorRoute;
    }
    if (detector.vst3DetectorRoute) {
        project.vst3DetectorRoute = detector.vst3DetectorRoute;
    }
    return project;
}

function createCapturingTransport(
    frames: number,
    onMapBatch?: (input: MapGraphBatchInput) => unknown
): { transport: NativeGraphTransport; commands: NativeGraphWireCommand[] } {
    const commands: NativeGraphWireCommand[] = [];
    const reject = () => Promise.reject(new Error('unexpected transport call'));
    const base: NativeGraphTransport = {
        registerTimelineSample: () => Promise.resolve({ frames }),
        beginLevainBank: reject,
        registerLevainSample: reject,
        commitLevainBank: reject,
        releaseLevainBank: reject,
        renderGraphOffline: () => Promise.resolve(new Uint8Array(frames * 8)),
        beginGraphOffline: reject,
        nextGraphOfflineSection: reject,
        applyGraphCommands: reject,
        mapGraphBatch: (input: MapGraphBatchInput) => {
            commands.push(...input.batch.commands);
            if (onMapBatch) {
                return Promise.resolve(onMapBatch(input));
            }
            return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
        },
    };
    return { transport: withNativeTimelineMaterialTransport(base), commands };
}

function seedScannedEffect(pluginId: string, format: 'clap' | 'vst3', descriptorId: string): void {
    pluginScanStore.set({
        ...defaultPluginScanState,
        scannedPlugins: [
            {
                id: pluginId,
                name: 'Hosted Comp',
                vendor: 'Vendor',
                format,
                category: 'effect',
                path: `/plugins/${pluginId}.${format}`,
                version: '1',
                descriptor_id: descriptorId,
                num_inputs: 4,
                num_outputs: 2,
                num_parameters: 0,
                has_custom_ui: false,
            },
        ],
    });
}

function clapDetectorCommand(portId = 2): AudioGraphCommand {
    return {
        kind: 'connect-clap-detector',
        sourceStripId: 'key-track',
        sourceChannel: 'left',
        target: {
            deviceId: 'dev-comp',
            instanceId: 'inst-clap-1',
            engineIncarnation: INCARNATION,
            portId,
            projectEndpoint: { trackId: 'target-track', descriptorId: 'com.vendor.clap-comp', stoppedFence: 0 },
        },
    };
}

function vst3DetectorCommand(): AudioGraphCommand {
    return {
        kind: 'connect-vst3-detector',
        sourceStripId: 'key-track',
        sourceChannel: 'right',
        target: {
            deviceId: 'dev-comp',
            instanceId: 'inst-vst3-1',
            engineIncarnation: INCARNATION,
            projectEndpoint: {
                trackId: 'target-track',
                descriptorId: '0123456789ABCDEF0123456789ABCDEF',
                portName: 'Sidechain In',
                stoppedFence: 0,
            },
        },
    };
}

function mixCommands(
    renderableTracks: Track[],
    savedDetectorRoute: SavedOfflineDetectorRoute | null,
    contributingTrackIds: ReadonlySet<string>
) {
    return buildNativeOfflineGraphCommands({
        renderableTracks,
        savedDetectorRoute,
        engineIncarnation: INCARNATION,
        contributingTrackIds,
        soloGatedByTrackId: new Map(),
        vcaMultiplierByTrackId: new Map(),
    });
}

function subgraphCommandsFor(
    renderableTracks: Track[],
    projectTracks: Track[],
    targetTrackId: string,
    contributingTrackIds: ReadonlySet<string>,
    honorMutedTrackIds: ReadonlySet<string>,
    savedDetectorRoute: SavedOfflineDetectorRoute
) {
    return buildNativeSubgraphGraphCommands({
        renderableTracks,
        projectTracks,
        targetTrackId,
        printTrackIds: [],
        includeAutomation: true,
        includeTargetVca: false,
        contributingTrackIds,
        honorMutedTrackIds,
        savedDetectorRoute,
        engineIncarnation: INCARNATION,
        projectDevice: (device) => device,
    });
}

function captureMixInput(
    tracks: Track[],
    detector: { clapDetectorRoute?: SavedClapDetectorRoute; vst3DetectorRoute?: SavedVst3DetectorRoute },
    loadedIds: readonly string[]
) {
    const runtime: OfflineRenderRuntimeSource = {
        buffers: { get: () => undefined },
        deviceLatencyMs: new Map(),
        loadedExternalInstanceIds: new Set(loadedIds),
        externalPluginParameters: defaultExternalPluginParameterState,
        calibrationByDevice: new Map(),
        soloMode: 'sip',
    };
    return captureOfflineRenderInput(
        { durationBeats: 2, sampleRate: 48_000 },
        { project: createProject(tracks, detector), runtime }
    );
}

function createFakeAudioContext(): OfflineAudioContext {
    const param = {
        value: 1,
        setValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
    };
    const node = () => ({ gain: { ...param }, pan: { ...param, value: 0 }, connect: vi.fn(), disconnect: vi.fn() });
    return { createGain: node, createStereoPanner: node } as unknown as OfflineAudioContext;
}

async function expectExportError(run: () => Promise<unknown>, message: string): Promise<void> {
    let caught: unknown;
    try {
        await run();
    } catch (error) {
        caught = error;
    }
    expect(isAppError(caught)).toBe(true);
    expect(caught).toMatchObject({ _tag: 'Export', message });
}

describe('offline export saved CLAP and VST3 detector routes', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        runtimeMocks.onDesktopRuntime = true;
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
        pluginScanStore.set(defaultPluginScanState);
        sidechainStore.set(defaultSidechainStoreState);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        pluginScanStore.set(defaultPluginScanState);
        sidechainStore.set(defaultSidechainStoreState);
    });

    it('emits connect-clap-detector with projectEndpoint and serializes onto the native wire batch', async () => {
        const keyTrack = createTrack({ id: 'key-track', name: 'Kick' });
        const targetTrack = createTrack({ id: 'target-track', name: 'Bass', devices: [hostedDetectorDevice()] });
        const route = CLAP_ROUTE;
        const tracks = [keyTrack, targetTrack];
        const expectedCommand = clapDetectorCommand();
        const { routingCommands } = mixCommands(tracks, route, new Set(['key-track', 'target-track']));
        expect(routingCommands).toContainEqual(expectedCommand);
        const serialized = serializeAudioGraphCommandBatch({ schemaVersion: 1, commands: routingCommands });
        expect(serialized.commands).toContainEqual(expectedCommand);

        const { transport, commands } = createCapturingTransport(8);
        const renderResult = await renderOfflineWithNativeEngine({
            transport,
            receipt: { available: true, transport, engineIncarnation: INCARNATION },
            captured: captureMixInput(tracks, { clapDetectorRoute: route }, ['inst-clap-1']),
            sampleRate: 48_000,
            frameCount: 8,
            durationSeconds: 8 / 48_000,
            masterGainValue: 1,
            defaultTempo: 120,
            changes: [],
            projectPpqEndpoints,
            resolveTempoAtBeat,
            renderableTracks: tracks,
            scheduledTracks: [],
            contributingTrackIds: new Set(['key-track', 'target-track']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });
        expect(renderResult.outcome).toBe('rendered');
        expect(commands).toContainEqual(expectedCommand);
    });

    it('emits connect-vst3-detector in mixdown and subgraph renders and serializes cleanly', () => {
        const keyTrack = createTrack({ id: 'key-track', name: 'Snare' });
        const device = hostedDetectorDevice({
            externalPluginId: 'plugin-vst3-comp',
            externalInstanceId: 'inst-vst3-1',
        });
        const targetTrack = createTrack({ id: 'target-track', name: 'Pad', devices: [device] });
        const route = VST3_ROUTE;
        const tracks = [keyTrack, targetTrack];
        const expected = vst3DetectorCommand();
        const contributors = new Set(['key-track', 'target-track']);
        expect(mixCommands(tracks, route, contributors).routingCommands).toContainEqual(expected);
        const subgraph = subgraphCommandsFor(
            tracks,
            tracks,
            'target-track',
            contributors,
            new Set(['key-track']),
            route
        );
        expect(subgraph.routingCommands).toContainEqual(expected);
        const wire = serializeAudioGraphCommandBatch({ schemaVersion: 1, commands: subgraph.routingCommands });
        expect(wire.commands).toContainEqual(expected);
    });

    it('omits detector commands when absent, bypassed, mismatched, non-contributing, or excluded', () => {
        const keyTrack = createTrack({ id: 'key-track', name: 'Kick' });
        const targetTrack = createTrack({ id: 'target-track', name: 'Bass', devices: [hostedDetectorDevice()] });
        const route = CLAP_ROUTE;
        const all = new Set(['key-track', 'target-track']);
        const bypassed = createTrack({ ...targetTrack, devices: [hostedDetectorDevice({ bypassed: true })] });
        const other = createTrack({ ...targetTrack, devices: [hostedDetectorDevice({ externalPluginId: 'other' })] });
        const cases: Array<[Track[], SavedOfflineDetectorRoute | null, ReadonlySet<string>]> = [
            [[keyTrack, targetTrack], null, all],
            [[keyTrack, bypassed], route, all],
            [[keyTrack, other], route, all],
            [[keyTrack, targetTrack], route, new Set(['key-track'])],
            [[targetTrack], route, new Set(['target-track'])],
        ];
        const filterClap = (cmds: readonly AudioGraphCommand[]) =>
            cmds.filter((command) => command.kind === 'connect-clap-detector');
        for (const [tracks, savedRoute, contributors] of cases) {
            expect(filterClap(mixCommands(tracks, savedRoute, contributors).routingCommands)).toEqual([]);
        }
        const subgraph = subgraphCommandsFor(
            [keyTrack],
            [keyTrack, targetTrack],
            'key-track',
            new Set(['key-track']),
            new Set(),
            route
        );
        expect(filterClap(subgraph.routingCommands)).toEqual([]);
    });

    it('emits detector route when source is muted in mixdown and credits unmuted key reachability', () => {
        const mutedKey = createTrack({ id: 'key-track', name: 'Kick', muted: true });
        const unmutedKeyToMutedBus = createTrack({
            id: 'key-track',
            name: 'Kick',
            muted: false,
            outputId: 'muted-bus',
        });
        const mutedBus = createTrack({ id: 'muted-bus', name: 'Muted Bus', kind: 'bus', muted: true });
        const targetTrack = createTrack({ id: 'target-track', name: 'Bass', devices: [hostedDetectorDevice()] });
        const route = CLAP_ROUTE;

        const mutedResult = mixCommands([mutedKey, targetTrack], route, new Set(['target-track']));
        expect(mutedResult.routingCommands.filter((command) => command.kind === 'connect-clap-detector')).toHaveLength(
            1
        );

        const input = captureMixInput([unmutedKeyToMutedBus, mutedBus, targetTrack], { clapDetectorRoute: route }, [
            'inst-clap-1',
        ]);
        const plan = resolveOfflineMixPlan(input);
        expect(plan.contributingTrackIds.has('key-track')).toBe(true);
    });

    it('keeps soloed target detector key scheduled and applies sendAudition flags on the key strip', () => {
        const keyTrack = createTrack({
            id: 'key-track',
            name: 'Kick',
            sends: [{ busId: 'fx-bus', level: 0.4, preFader: false }] as Track['sends'],
        });
        const fxBus = createTrack({ id: 'fx-bus', name: 'FX Bus', kind: 'bus' });
        const targetTrack = createTrack({
            id: 'target-track',
            name: 'Bass',
            soloed: true,
            devices: [hostedDetectorDevice()],
        });
        const route = CLAP_ROUTE;
        const input = captureMixInput([keyTrack, fxBus, targetTrack], { clapDetectorRoute: route }, ['inst-clap-1']);
        const plan = resolveOfflineMixPlan(input);
        expect(plan.scheduledTracks.map((track) => track.id)).toContain('key-track');
        const { stripCommands, routingCommands } = buildNativeOfflineGraphCommands({
            renderableTracks: plan.allRenderableTracks,
            captured: input,
            savedDetectorRoute: route,
            engineIncarnation: INCARNATION,
            contributingTrackIds: plan.contributingTrackIds,
            soloGatedByTrackId: plan.soloGatedByTrackId,
            sendAudition: plan.sendAudition,
            vcaMultiplierByTrackId: plan.vcaMultiplierByTrackId,
        });
        const keyStrip = stripCommands.find(
            (command): command is Extract<AudioGraphCommand, { kind: 'create-track-strip' }> =>
                command.kind === 'create-track-strip' && command.trackId === 'key-track'
        );
        expect(keyStrip?.state.soloGated).toBe(false);
        expect(keyStrip?.state.directOutputMuted).toBe(true);
        const gatedSend = routingCommands.find(
            (command): command is Extract<AudioGraphCommand, { kind: 'add-send' }> =>
                command.kind === 'add-send' && command.trackId === 'key-track' && command.busId === 'fx-bus'
        );
        expect(gatedSend?.soloGated).toBe(true);
    });

    it(
        'propagates native offline refusal as ExportError without Web Audio fallback or mutating sidechainStore',
        async () => {
            seedScannedEffect('plugin-clap-comp', 'clap', 'com.vendor.clap-comp');
            const route = CLAP_ROUTE;
            sidechainStore.set({ routes: [], clapDetectorRoute: route });
            const beforeStore = structuredClone(sidechainStore.value);
            const onWarning = vi.fn();

            const { transport } = createCapturingTransport(8, (batchInput) => {
                if (batchInput.batch.commands.some((command) => command.kind === 'connect-clap-detector')) {
                    return {
                        acceptance: 'rejected',
                        application: 'not-applied',
                        reason: 'detector port rejected by plugin',
                    };
                }
                return { acceptance: 'accepted', application: 'applied', reports: [] };
            });
            runtimeMocks.availability = {
                available: true,
                transport,
                graphCapabilities: { fractionalClipFadeIntervals: true },
                engineIncarnation: INCARNATION,
            } satisfies NativeGraphAvailability;

            const tracks = [
                createTrack({ id: 'key-track', name: 'Kick' }),
                createTrack({ id: 'target-track', name: 'Target', devices: [hostedDetectorDevice()] }),
            ];
            const input = captureMixInput(tracks, { clapDetectorRoute: route }, ['inst-clap-1']);
            const plan = resolveOfflineMixPlan(input);

            await expectExportError(
                () => tryNativeOfflineRender(input, plan, { onWarning }),
                'Audio export failed for saved CLAP detector route on "Target": ' +
                    'the native engine refused to route the outputs and sends: detector port rejected by plugin'
            );
            expect(onWarning).not.toHaveBeenCalled();
            expect(sidechainStore.value).toEqual(beforeStore);
        }
    );

    it.each([
        {
            format: 'CLAP' as const,
            device: hostedDetectorDevice({ externalInstanceId: undefined }),
            detector: { clapDetectorRoute: CLAP_ROUTE },
            seedStore: () => sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_ROUTE }),
        },
        {
            format: 'VST3' as const,
            device: hostedDetectorDevice({
                externalPluginId: 'plugin-vst3-comp',
                externalInstanceId: 'inst-vst3-missing',
            }),
            detector: { vst3DetectorRoute: VST3_ROUTE },
            seedStore: () => sidechainStore.set({ routes: [], vst3DetectorRoute: VST3_ROUTE }),
        },
    ])(
        'throws ExportError for unloaded saved $format detector plugin without mutating sidechainStore',
        async ({ format, device, detector, seedStore }) => {
            seedStore();
            const beforeStore = structuredClone(sidechainStore.value);
            const { transport } = createCapturingTransport(8);
            runtimeMocks.availability = { available: true, transport, engineIncarnation: INCARNATION };

            const tracks = [
                createTrack({ id: 'key-track', name: 'Kick' }),
                createTrack({ id: 'target-track', name: 'Target', devices: [device] }),
            ];
            const input = captureMixInput(tracks, detector, []);
            const plan = resolveOfflineMixPlan(input);

            await expectExportError(
                () => tryNativeOfflineRender(input, plan, {}),
                `Audio export cannot render saved ${format} detector route on "Target" ` +
                    'because hosted plugin "Hosted Comp" is not loaded.'
            );
            expect(sidechainStore.value).toEqual(beforeStore);
        }
    );

    it(
        'refuses connect-clap-detector and connect-vst3-detector in Web Audio offline backend and describer',
        async () => {
            const expectedReason = 'Hosted plugin detector routes require native desktop offline rendering';
            for (const command of [clapDetectorCommand(0), vst3DetectorCommand()]) {
                expect(describeUnsupportedOfflineCommand(command)).toBe(expectedReason);
                const fakeContext = createFakeAudioContext();
                const backend = createWebAudioOfflineBackend({
                    context: fakeContext,
                    masterNode: fakeContext.createGain(),
                });
                const result = await backend.apply({ schemaVersion: 1, commands: [command] });
                expect(result).toMatchObject({
                    acceptance: 'rejected',
                    application: 'not-applied',
                    reason: expect.stringContaining(expectedReason),
                });
            }
        }
    );
});
