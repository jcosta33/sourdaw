import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { isAppError } from '#/infra/errors/isAppError';
import { type Device, type Track } from '#/modules/Arrangement/stores';
import { createTrack as createBaseTrack } from '#/modules/Arrangement/useCases';
import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    externalPluginParameterStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { defaultSidechainStoreState, sidechainStore } from '#/modules/Routing/stores';
import { beatAtSecondsFromAnchor, projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

const mocks = vi.hoisted(() => ({
    availability: { available: false, reason: 'native unavailable', runtime: 'desktop' } as unknown,
}));

vi.mock('../../../repositories/nativeGraph/probeNativeGraphTransport', () => ({
    probeNativeGraphTransport: () => Promise.resolve(mocks.availability as NativeGraphAvailability),
}));
vi.mock('../../../repositories/deviceStrategy/isDesktopExternalPluginRuntime', () => ({
    isDesktopExternalPluginRuntime: () => true,
}));

import { withNativeTimelineMaterialTransport } from '../../../repositories/nativeGraph/__tests__/withNativeTimelineMaterialTransport';
import {
    type MapGraphBatchInput,
    type NativeGraphTransport,
} from '../../../repositories/nativeGraph/nativeGraphTransport';
import { type NativeGraphAvailability } from '../../../repositories/nativeGraph/probeNativeGraphTransport';
import { type NativeGraphWireCommand } from '../../../repositories/nativeGraph/serializeAudioGraphCommand';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { readLiveOfflineRenderProjectModels } from '../readLiveOfflineRenderProjectModels';
import { renderNativeSubgraphOffline } from '../renderNativeSubgraphOffline';
import { resolveRenderContext } from '../resolveRenderContext';

type SavedClap = NonNullable<OfflineRenderProjectSource['clapDetectorRoute']>;
type SavedVst3 = NonNullable<OfflineRenderProjectSource['vst3DetectorRoute']>;
registerDeviceEnginePorts();

const INC = '22222222-2222-4222-8222-222222222222:7';
const CLAP_DESC = 'com.vendor.clap-comp';
const VST3_DESC = '0123456789ABCDEF0123456789ABCDEF';
const CLAP_ROUTE: SavedClap = {
    id: 'r-clap',
    sourceTrackId: 'key-track',
    targetTrackId: 'target-track',
    targetDeviceId: 'dev-comp',
    clapDetector: { pluginId: 'clap-comp', descriptorId: CLAP_DESC, sourceChannel: 'left', portId: 3 },
};
const VST3_ROUTE: SavedVst3 = {
    id: 'r-vst3',
    sourceTrackId: 'key-track',
    targetTrackId: 'target-track',
    targetDeviceId: 'dev-comp',
    vst3Detector: { pluginId: 'vst3-comp', descriptorId: VST3_DESC, sourceChannel: 'right', portName: 'SC' },
};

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
    getChannelData = (ch: number) => this.channels[ch]!;
    copyToChannel = (src: Float32Array<ArrayBuffer>, ch: number) => this.channels[ch]!.set(src);
}

const makeTrack = (id: string, name: string, patch?: Partial<Track>): Track =>
    Object.assign(createBaseTrack({ id, name, kind: 'audio' }), patch);

const hostedDevice = (pluginId: string, instanceId: string): Device => ({
    id: 'dev-comp',
    name: 'Hosted Comp',
    type: 'external-plugin',
    bypassed: false,
    parameterValues: {},
    externalPluginId: pluginId,
    externalInstanceId: instanceId,
});

function createTransport(onMapBatch?: (input: MapGraphBatchInput) => unknown) {
    const commands: NativeGraphWireCommand[] = [];
    const reject = () => Promise.reject(new Error('unexpected transport call'));
    let remainingFrames = 0;
    const base: NativeGraphTransport = {
        registerTimelineSample: () => Promise.resolve({ frames: 8 }),
        beginLevainBank: reject,
        registerLevainSample: reject,
        commitLevainBank: reject,
        releaseLevainBank: reject,
        renderGraphOffline: () => Promise.resolve(new Uint8Array(64)),
        beginGraphOffline: ({ frames }) => {
            remainingFrames = frames;
            return Promise.resolve({ ok: true });
        },
        nextGraphOfflineSection: () => {
            const bytes = new Uint8Array(remainingFrames * 8);
            remainingFrames = 0;
            return Promise.resolve(bytes);
        },
        applyGraphCommands: reject,
        mapGraphBatch: (input) => {
            commands.push(...input.batch.commands);
            if (onMapBatch) {
                return Promise.resolve(onMapBatch(input));
            }
            return Promise.resolve({ acceptance: 'accepted', application: 'applied', reports: [] });
        },
    };
    return { transport: withNativeTimelineMaterialTransport(base), commands };
}

function seedEffect(pluginId: string, format: 'clap' | 'vst3', descriptorId: string, instanceId?: string): void {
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
    if (instanceId !== undefined) {
        externalPluginParameterStore.set({ byInstanceId: { [instanceId]: { engineAttached: false, parameters: [] } } });
    }
}

function runSubgraph(tracks: Track[], route: SavedClap | SavedVst3, targetTrackId: string, includeInserts = true) {
    const detector = 'vst3Detector' in route ? { vst3DetectorRoute: route } : { clapDetectorRoute: route };
    const project: OfflineRenderProjectSource = Object.assign(
        readLiveOfflineRenderProjectModels(),
        { tracks: { tracks, selectedTrackId: null, ghostClips: [] }, yeastProcessorsByDevice: {} },
        detector
    );
    return renderNativeSubgraphOffline({
        targetTrackId,
        renderTracks: tracks,
        printTrackIds: [],
        includeInserts,
        includeAutomation: true,
        includeSends: false,
        targetMixer: 'bake',
        includeTargetVca: false,
        cropPrintedLatency: true,
        shiftFrames: 0,
        source: { project },
        capturedInput: null,
        latency: { tracks, routes: [], deviceLatencyMs: new Map() },
        renderContext: resolveRenderContext({ durationBeats: 2, sampleRate: 48_000 }, project),
        baseFrameCount: 8,
        historyFrameCount: 0,
        outputFrameCount: 8,
        sampleRate: 48_000,
        projectTracks: tracks,
    });
}

async function expectExportFailure(run: () => Promise<unknown>, match: string | RegExp): Promise<void> {
    let caught: unknown;
    try {
        await run();
    } catch (error) {
        caught = error;
    }
    expect(isAppError(caught)).toBe(true);
    expect(caught).toMatchObject({ _tag: 'Export', message: expect.stringMatching(match) });
}

function resetStores(): void {
    pluginScanStore.set(defaultPluginScanState);
    externalPluginParameterStore.set(defaultExternalPluginParameterState);
    sidechainStore.set(defaultSidechainStoreState);
}

async function runEmittingSubgraph(tracks: Track[], route: SavedClap | SavedVst3) {
    const session = createTransport();
    mocks.availability = { available: true, transport: session.transport, engineIncarnation: INC };
    expect(await runSubgraph(tracks, route, 'target-track')).not.toBeNull();
    return session.commands;
}

describe('renderNativeSubgraphOffline saved CLAP and VST3 detector routes', () => {
    beforeEach(() => {
        vi.stubGlobal('AudioBuffer', StubAudioBuffer);
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflinePpqEndpointProjection({
            project: projectPpqEndpoints,
            resolveTempoAtBeat,
            beatAtSecondsFromAnchor,
        });
        resetStores();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        resetStores();
    });

    it('emits CLAP and VST3 detector routes with probe incarnation and honors muted key strip', async () => {
        const keyTrack = makeTrack('key-track', 'Kick', { muted: true });
        seedEffect('clap-comp', 'clap', CLAP_DESC, 'inst-clap');
        const clapTarget = makeTrack('target-track', 'Bass', { devices: [hostedDevice('clap-comp', 'inst-clap')] });
        const clapCommands = await runEmittingSubgraph([keyTrack, clapTarget], CLAP_ROUTE);
        expect(clapCommands).toContainEqual({
            kind: 'connect-clap-detector',
            sourceStripId: 'key-track',
            sourceChannel: 'left',
            target: {
                deviceId: 'dev-comp',
                instanceId: 'inst-clap',
                engineIncarnation: INC,
                portId: 3,
                projectEndpoint: { trackId: 'target-track', descriptorId: CLAP_DESC, stoppedFence: 0 },
            },
        });
        const keyStrip = clapCommands.find(
            (c): c is Extract<NativeGraphWireCommand, { kind: 'create-track-strip' }> =>
                c.kind === 'create-track-strip' && c.trackId === 'key-track'
        );
        expect(keyStrip?.honorMuted).toBe(true);

        seedEffect('vst3-comp', 'vst3', VST3_DESC, 'inst-vst3');
        const vst3Target = makeTrack('target-track', 'Pad', { devices: [hostedDevice('vst3-comp', 'inst-vst3')] });
        const vst3Commands = await runEmittingSubgraph([keyTrack, vst3Target], VST3_ROUTE);
        expect(vst3Commands).toContainEqual({
            kind: 'connect-vst3-detector',
            sourceStripId: 'key-track',
            sourceChannel: 'right',
            target: {
                deviceId: 'dev-comp',
                instanceId: 'inst-vst3',
                engineIncarnation: INC,
                projectEndpoint: { trackId: 'target-track', descriptorId: VST3_DESC, portName: 'SC', stoppedFence: 0 },
            },
        });
    });

    it('throws ExportError on unavailable native, unloaded plugin, or routing refusal', async () => {
        sidechainStore.set({ routes: [], clapDetectorRoute: CLAP_ROUTE });
        const beforeStore = structuredClone(sidechainStore.value);
        const tracks = [
            makeTrack('key-track', 'Kick'),
            makeTrack('target-track', 'Target', { devices: [hostedDevice('clap-comp', 'inst-clap')] }),
        ];

        mocks.availability = { available: false, reason: 'addon missing', runtime: 'desktop' };
        await expectExportFailure(() => runSubgraph(tracks, CLAP_ROUTE, 'target-track'), /not loaded/);
        seedEffect('clap-comp', 'clap', CLAP_DESC, 'inst-clap');
        await expectExportFailure(() => runSubgraph(tracks, CLAP_ROUTE, 'target-track'), /addon missing/);

        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        const { transport } = createTransport((batch) => {
            if (batch.batch.commands.some((c) => c.kind === 'connect-clap-detector')) {
                return { acceptance: 'rejected', application: 'not-applied', reason: 'port refused' };
            }
            return { acceptance: 'accepted', application: 'applied', reports: [] };
        });
        mocks.availability = { available: true, transport, engineIncarnation: INC };
        await expectExportFailure(() => runSubgraph(tracks, CLAP_ROUTE, 'target-track'), /not loaded/);

        seedEffect('clap-comp', 'clap', CLAP_DESC, 'inst-clap');
        await expectExportFailure(
            () => runSubgraph(tracks, CLAP_ROUTE, 'target-track'),
            'Audio export failed for saved CLAP detector route on "Target": ' +
                'the native engine refused to route the outputs and sends: port refused'
        );
        expect(sidechainStore.value).toEqual(beforeStore);
    });

    it('returns null without throwing when includeInserts is false or target does not contribute', async () => {
        mocks.availability = { available: false, reason: 'addon missing', runtime: 'desktop' };
        const keyTrack = makeTrack('key-track', 'Kick');
        const dryTarget = makeTrack('target-track', 'Target', { devices: [hostedDevice('clap-comp', 'inst-clap')] });
        expect(await runSubgraph([keyTrack, dryTarget], CLAP_ROUTE, 'target-track', false)).toBeNull();

        const loopTarget = makeTrack('target-track', 'Dead Loop', {
            outputId: 'target-track',
            devices: [hostedDevice('clap-comp', 'inst-clap')],
        });
        const loopTracks = [makeTrack('print-track', 'Print'), keyTrack, loopTarget];
        expect(await runSubgraph(loopTracks, CLAP_ROUTE, 'print-track')).toBeNull();
    });
});
