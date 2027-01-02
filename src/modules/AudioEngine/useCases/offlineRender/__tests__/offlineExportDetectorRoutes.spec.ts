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
    constructor(options: { length: number; numberOfChannels: number; sampleRate: number }) {
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels;
        this.sampleRate = options.sampleRate;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: options.numberOfChannels }, () => new Float32Array(options.length));
    }
    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        return this.channels[channel]!;
    }
    copyToChannel(source: Float32Array<ArrayBuffer>, channel: number): void {
        this.getChannelData(channel).set(source);
    }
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

function clapRoute(): SavedClapDetectorRoute {
    return {
        id: 'route-clap',
        sourceTrackId: 'key-track',
        targetTrackId: 'target-track',
        targetDeviceId: 'dev-comp',
        clapDetector: { pluginId: 'plugin-clap-comp', descriptorId: 'com.vendor.clap-comp', sourceChannel: 'left', portId: 2 },
    };
}

function vst3Route(): SavedVst3DetectorRoute {
    return {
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
}

function createProject(
    tracks: Track[],
    detector: { clapDetectorRoute?: SavedClapDetectorRoute; vst3DetectorRoute?: SavedVst3DetectorRoute } = {}
): OfflineRenderProjectSource {
    return {
        tracks: { tracks, selectedTrackId: null, ghostClips: [] },
        midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        transport: { ...defaultTransportState, tempo: 120 },
        tempoMap: null,
        timeSignatureMap: null,
        automationLanes: [],
        takeLanes: null,
        gainEnvelopes: {},
        sidechainRoutes: [],
        ...(detector.clapDetectorRoute ? { clapDetectorRoute: detector.clapDetectorRoute } : {}),
        ...(detector.vst3DetectorRoute ? { vst3DetectorRoute: detector.vst3DetectorRoute } : {}),
        grooveTemplates: null,
        chordTrack: null,
        yeastProcessorsByDevice: {},
    };
}

function createRuntime(loadedIds: readonly string[]): OfflineRenderRuntimeSource {
    return {
        buffers: { get: () => undefined },
        deviceLatencyMs: new Map(),
        loadedExternalInstanceIds: new Set(loadedIds),
        externalPluginParameters: defaultExternalPluginParameterState,
        calibrationByDevice: new Map(),
        soloMode: 'single',
    };
}

function createCapturingTransport(
    frames: number,
    mapBatchResult: { acceptance: 'accepted'; application: 'applied'; reports: [] } | { acceptance: 'rejected'; application: 'not-applied'; reason: string } = {
        acceptance: 'accepted',
        application: 'applied',
        reports: [],
    }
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
            return Promise.resolve(mapBatchResult);
        },
    };
    return { transport: withNativeTimelineMaterialTransport(base), commands };
}

function seedScannedEffect(pluginId: string, format: 'clap' | 'vst3', descriptorId: string): void {
    pluginScanStore.set({
        ...defaultPluginScanState,
        scannedPlugins: [{
            id: pluginId, name: 'Hosted Comp', vendor: 'Vendor', format, category: 'effect',
            path: `/plugins/${pluginId}.${format}`, version: '1', descriptor_id: descriptorId,
            num_inputs: 4, num_outputs: 2, num_parameters: 0, has_custom_ui: false,
        }],
    });
}

function createFakeAudioContext(): OfflineAudioContext {
    const fakeParam = { value: 1, setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(), linearRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn() };
    const fakeNode = () => ({ gain: { ...fakeParam }, pan: { ...fakeParam, value: 0 }, connect: vi.fn(), disconnect: vi.fn() });
    return { createGain: fakeNode, createStereoPanner: fakeNode } as unknown as OfflineAudioContext;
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
        const targetTrack = createTrack({
            id: 'target-track',
            name: 'Bass',
            devices: [hostedDetectorDevice()],
        });
        const route = clapRoute();
        const tracks = [keyTrack, targetTrack];

        const { routingCommands } = buildNativeOfflineGraphCommands({
            renderableTracks: tracks,
            savedDetectorRoute: route,
            engineIncarnation: INCARNATION,
            contributingTrackIds: new Set(['key-track', 'target-track']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });

        const expectedCommand: AudioGraphCommand = {
            kind: 'connect-clap-detector',
            sourceStripId: 'key-track',
            sourceChannel: 'left',
            target: {
                deviceId: 'dev-comp',
                instanceId: 'inst-clap-1',
                engineIncarnation: INCARNATION,
                portId: 2,
                projectEndpoint: {
                    trackId: 'target-track',
                    descriptorId: 'com.vendor.clap-comp',
                    stoppedFence: 0,
                },
            },
        };
        expect(routingCommands).toContainEqual(expectedCommand);

        const wireBatch = serializeAudioGraphCommandBatch({ schemaVersion: 1, commands: routingCommands });
        expect(wireBatch.commands).toContainEqual(expectedCommand);

        const { transport, commands } = createCapturingTransport(8);
        const input = captureOfflineRenderInput(
            { durationBeats: 2, sampleRate: 48_000 },
            { project: createProject(tracks, { clapDetectorRoute: route }), runtime: createRuntime(['inst-clap-1']) }
        );
        const receipt: Extract<NativeGraphAvailability, { available: true }> = {
            available: true,
            transport,
            engineIncarnation: INCARNATION,
        };
        const renderResult = await renderOfflineWithNativeEngine({
            transport,
            receipt,
            captured: input,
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

    it('emits connect-vst3-detector with projectEndpoint in both mixdown and subgraph renders and serializes cleanly', () => {
        const keyTrack = createTrack({ id: 'key-track', name: 'Snare' });
        const targetTrack = createTrack({
            id: 'target-track',
            name: 'Pad',
            devices: [
                hostedDetectorDevice({
                    externalPluginId: 'plugin-vst3-comp',
                    externalInstanceId: 'inst-vst3-1',
                }),
            ],
        });
        const route = vst3Route();
        const tracks = [keyTrack, targetTrack];
        const expectedCommand: AudioGraphCommand = {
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

        const mixCommands = buildNativeOfflineGraphCommands({
            renderableTracks: tracks,
            savedDetectorRoute: route,
            engineIncarnation: INCARNATION,
            contributingTrackIds: new Set(['key-track', 'target-track']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });
        expect(mixCommands.routingCommands).toContainEqual(expectedCommand);

        const subgraphCommands = buildNativeSubgraphGraphCommands({
            renderableTracks: tracks,
            projectTracks: tracks,
            targetTrackId: 'target-track',
            printTrackIds: [],
            includeAutomation: true,
            includeTargetVca: false,
            contributingTrackIds: new Set(['key-track', 'target-track']),
            honorMutedTrackIds: new Set(['key-track']),
            savedDetectorRoute: route,
            engineIncarnation: INCARNATION,
            projectDevice: (device) => device,
        });
        expect(subgraphCommands.routingCommands).toContainEqual(expectedCommand);

        const wireBatch = serializeAudioGraphCommandBatch({
            schemaVersion: 1,
            commands: subgraphCommands.routingCommands,
        });
        expect(wireBatch.commands).toContainEqual(expectedCommand);
    });

    it('omits detector commands when route is absent, device bypassed/mismatched, target non-contributing, or endpoint excluded', () => {
        const keyTrack = createTrack({ id: 'key-track', name: 'Kick' });
        const targetTrack = createTrack({ id: 'target-track', name: 'Bass', devices: [hostedDetectorDevice()] });
        const route = clapRoute();
        const fullContributors = new Set(['key-track', 'target-track']);
        const base = { soloGatedByTrackId: new Map<string, boolean>(), vcaMultiplierByTrackId: new Map<string, number>(), engineIncarnation: INCARNATION };
        const cases: Array<{ renderableTracks: Track[]; savedDetectorRoute: SavedOfflineDetectorRoute | null; contributingTrackIds: ReadonlySet<string> }> = [
            { renderableTracks: [keyTrack, targetTrack], savedDetectorRoute: null, contributingTrackIds: fullContributors },
            { renderableTracks: [keyTrack, createTrack({ ...targetTrack, devices: [hostedDetectorDevice({ bypassed: true })] })], savedDetectorRoute: route, contributingTrackIds: fullContributors },
            { renderableTracks: [keyTrack, createTrack({ ...targetTrack, devices: [hostedDetectorDevice({ externalPluginId: 'other-plugin' })] })], savedDetectorRoute: route, contributingTrackIds: fullContributors },
            { renderableTracks: [keyTrack, targetTrack], savedDetectorRoute: route, contributingTrackIds: new Set(['key-track']) },
            { renderableTracks: [targetTrack], savedDetectorRoute: route, contributingTrackIds: new Set(['target-track']) },
        ];
        for (const entry of cases) {
            const { routingCommands } = buildNativeOfflineGraphCommands({ ...base, ...entry });
            expect(routingCommands.filter((command) => command.kind === 'connect-clap-detector')).toEqual([]);
        }
        const subgraph = buildNativeSubgraphGraphCommands({
            renderableTracks: [keyTrack],
            projectTracks: [keyTrack, targetTrack],
            targetTrackId: 'key-track',
            printTrackIds: [],
            includeAutomation: true,
            includeTargetVca: false,
            contributingTrackIds: new Set(['key-track']),
            honorMutedTrackIds: new Set(),
            savedDetectorRoute: route,
            engineIncarnation: INCARNATION,
            projectDevice: (device) => device,
        });
        expect(subgraph.routingCommands.filter((command) => command.kind === 'connect-clap-detector')).toEqual([]);
    });

    it('keeps emitting when source is muted in mixdown and omits when source is excluded, while reachability credits unmuted key feeding target', () => {
        const mutedKey = createTrack({ id: 'key-track', name: 'Kick', muted: true });
        const unmutedKeyToSilentSink = createTrack({ id: 'key-track', name: 'Kick', muted: false, outputId: 'muted-bus' });
        const mutedBus = createTrack({ id: 'muted-bus', name: 'Muted Bus', kind: 'bus', muted: true });
        const targetTrack = createTrack({
            id: 'target-track',
            name: 'Bass',
            devices: [hostedDetectorDevice()],
        });
        const route = clapRoute();

        const mutedResult = buildNativeOfflineGraphCommands({
            renderableTracks: [mutedKey, targetTrack],
            savedDetectorRoute: route,
            engineIncarnation: INCARNATION,
            contributingTrackIds: new Set(['target-track']),
            soloGatedByTrackId: new Map(),
            vcaMultiplierByTrackId: new Map(),
        });
        expect(mutedResult.routingCommands.filter((command) => command.kind === 'connect-clap-detector')).toHaveLength(1);

        const input = captureOfflineRenderInput(
            { durationBeats: 2, sampleRate: 48_000 },
            {
                project: createProject([unmutedKeyToSilentSink, mutedBus, targetTrack], { clapDetectorRoute: route }),
                runtime: createRuntime(['inst-clap-1']),
            }
        );
        const plan = resolveOfflineMixPlan(input);
        expect(plan.contributingTrackIds.has('key-track')).toBe(true);
    });

    it('propagates native offline refusal as ExportError without Web Audio fallback or mutating sidechainStore', async () => {
        seedScannedEffect('plugin-clap-comp', 'clap', 'com.vendor.clap-comp');
        const route = clapRoute();
        sidechainStore.set({ routes: [], clapDetectorRoute: route });
        const beforeStore = structuredClone(sidechainStore.value);

        const { transport } = createCapturingTransport(8, {
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'detector port rejected by plugin',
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
        const input = captureOfflineRenderInput(
            { durationBeats: 2, sampleRate: 48_000 },
            { project: createProject(tracks, { clapDetectorRoute: route }), runtime: createRuntime(['inst-clap-1']) }
        );
        const plan = resolveOfflineMixPlan(input);

        let caught: unknown;
        try {
            await tryNativeOfflineRender(input, plan, {});
        } catch (error) {
            caught = error;
        }

        expect(isAppError(caught)).toBe(true);
        expect(caught).toMatchObject({
            _tag: 'Export',
            message: 'Audio export failed for saved CLAP detector route on "Target": detector port rejected by plugin',
        });
        expect(sidechainStore.value).toEqual(beforeStore);
    });

    it.each([
        {
            format: 'CLAP' as const,
            device: hostedDetectorDevice({ externalInstanceId: undefined }),
            project: (tracks: Track[]) => createProject(tracks, { clapDetectorRoute: clapRoute() }),
            seedStore: () => sidechainStore.set({ routes: [], clapDetectorRoute: clapRoute() }),
        },
        {
            format: 'VST3' as const,
            device: hostedDetectorDevice({
                externalPluginId: 'plugin-vst3-comp',
                externalInstanceId: 'inst-vst3-missing',
            }),
            project: (tracks: Track[]) => createProject(tracks, { vst3DetectorRoute: vst3Route() }),
            seedStore: () => sidechainStore.set({ routes: [], vst3DetectorRoute: vst3Route() }),
        },
    ])(
        'throws ExportError when saved $format detector target plugin is unloaded/missing without mutating sidechainStore',
        async ({ format, device, project, seedStore }) => {
            seedStore();
            const beforeStore = structuredClone(sidechainStore.value);
            const { transport } = createCapturingTransport(8);
            runtimeMocks.availability = {
                available: true,
                transport,
                engineIncarnation: INCARNATION,
            } satisfies NativeGraphAvailability;

            const tracks = [
                createTrack({ id: 'key-track', name: 'Kick' }),
                createTrack({ id: 'target-track', name: 'Target', devices: [device] }),
            ];
            const input = captureOfflineRenderInput(
                { durationBeats: 2, sampleRate: 48_000 },
                { project: project(tracks), runtime: createRuntime([]) }
            );
            const plan = resolveOfflineMixPlan(input);

            let caught: unknown;
            try {
                await tryNativeOfflineRender(input, plan, {});
            } catch (error) {
                caught = error;
            }

            expect(isAppError(caught)).toBe(true);
            expect(caught).toMatchObject({
                _tag: 'Export',
                message:
                    `Audio export cannot render saved ${format} detector route on "Target" ` +
                    'because hosted plugin "Hosted Comp" is not loaded.',
            });
            expect(sidechainStore.value).toEqual(beforeStore);
        }
    );

    it('refuses connect-clap-detector and connect-vst3-detector in Web Audio offline backend and describer', async () => {
        const commands: AudioGraphCommand[] = [
            {
                kind: 'connect-clap-detector',
                sourceStripId: 'key-track',
                sourceChannel: 'left',
                target: {
                    deviceId: 'dev-comp',
                    instanceId: 'inst-clap-1',
                    engineIncarnation: INCARNATION,
                    portId: 0,
                    projectEndpoint: { trackId: 'target-track', descriptorId: 'com.vendor.clap-comp', stoppedFence: 0 },
                },
            },
            {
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
            },
        ];

        for (const command of commands) {
            expect(describeUnsupportedOfflineCommand(command)).toBe(
                'Hosted plugin detector routes require native desktop offline rendering'
            );
            const fakeContext = createFakeAudioContext();
            const backend = createWebAudioOfflineBackend({ context: fakeContext, masterNode: fakeContext.createGain() });
            const result = await backend.apply({ schemaVersion: 1, commands: [command] });
            expect(result).toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: expect.stringContaining('Hosted plugin detector routes require native desktop offline rendering'),
            });
        }
    });
});
