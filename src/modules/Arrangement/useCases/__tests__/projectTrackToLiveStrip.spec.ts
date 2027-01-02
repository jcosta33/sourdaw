import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    engineParameterAdmissionRegistry,
    type initializeTrackStripFromSnapshot,
} from '#/modules/AudioEngine/useCases';
import { type activateExternalPlugin } from '#/modules/PluginHost/useCases';
import { type getAllSidechainRoutes } from '#/modules/Routing/useCases';

import { trackStore } from '../../stores/trackStore';
import { createTrack } from '../createTrack';
import { hostedPluginProjectIdentity } from '../hostedPluginProjectIdentity';
import { projectTrackToLiveStrip } from '../projectTrackToLiveStrip';
import { applySoloLogic } from '../toggleTrackState/applySoloLogic';

const mocks = vi.hoisted(() => ({
    getRuntimeGraphRevision: vi.fn(() => 0),
    initializeTrackStripFromSnapshot: vi.fn<
        (
            ...args: Parameters<typeof initializeTrackStripFromSnapshot>
        ) => ReturnType<typeof initializeTrackStripFromSnapshot>
    >(() => ({
        acceptance: 'accepted' as const,
        application: 'applied' as const,
        correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
        runtimeRevision: 1,
    })),
    initializeRetiredCrumbsFromSnapshot: vi.fn(() => ({
        status: 'rehydrated' as const,
        graph: {
            acceptance: 'accepted' as const,
            application: 'applied' as const,
            correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
            runtimeRevision: 1,
        },
        deviceIds: ['retired'],
    })),
    ensureTrackStrip: vi.fn(),
    setTrackOutput: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
    addDeviceToStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
    updateDeviceBypass: vi.fn(),
    activateExternalPlugin: vi.fn<typeof activateExternalPlugin>(),
    setSend: vi.fn(),
    wireSidechainRoutes: vi.fn(),
    getAllSidechainRoutes: vi.fn<typeof getAllSidechainRoutes>(() => []),
    resolveToasterPadBinding: vi.fn(),
    reportLatency: vi.fn(),
    soloMode: 'sip',
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
        activateExternalPlugin: mocks.activateExternalPlugin,
        isFaustInstrumentModule: actual.isFaustInstrumentModule,
        isFaustModule: actual.isFaustModule,
        findScannedPluginForDevice: actual.findScannedPluginForDevice,
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        readExternalPluginStatesBeforeEngineRetire: actual.readExternalPluginStatesBeforeEngineRetire,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        getRuntimeGraphRevision: mocks.getRuntimeGraphRevision,
        initializeTrackStripFromSnapshot: mocks.initializeTrackStripFromSnapshot,
        initializeRetiredCrumbsFromSnapshot: mocks.initializeRetiredCrumbsFromSnapshot,
        ensureTrackStrip: mocks.ensureTrackStrip,
        setTrackOutput: mocks.setTrackOutput,
        setTrackGain: mocks.setTrackGain,
        setTrackVcaMultiplier: vi.fn(),
        setTrackPan: mocks.setTrackPan,
        setTrackMute: mocks.setTrackMute,
        setTrackSoloGate: mocks.setTrackSoloGate,
        addDeviceToStrip: mocks.addDeviceToStrip,
        updateDeviceParam: mocks.updateDeviceParam,
        updateDeviceBypass: mocks.updateDeviceBypass,
        resolveToasterPadBinding: mocks.resolveToasterPadBinding,
        reportLatency: mocks.reportLatency,
        createRuntimeGraphTopologyFingerprint: vi.fn(),
    };
});

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        ...actual,
        captureProjectRevision: () => 'project-revision-1',
        captureProjectRootIdentity: actual.captureProjectRootIdentity,
        getCrdtDoc: actual.getCrdtDoc,
    };
});

vi.mock('#/modules/Routing/useCases', () => ({
    setSend: mocks.setSend,
    wireSidechainRoutes: mocks.wireSidechainRoutes,
    getAllSidechainRoutes: mocks.getAllSidechainRoutes,
}));

vi.mock('../../stores/soloModeStore', () => ({
    soloModeStore: {
        get value() {
            return { soloMode: mocks.soloMode };
        },
    },
}));

const initializationFailureResults = [
    { acceptance: 'rejected', application: 'not-applied', reason: 'runtime revision is stale' },
    {
        acceptance: 'accepted',
        application: 'needs-reconcile',
        compensation: 'failed',
        correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
        reason: 'strip publication needs repair',
        runtimeRevision: 1,
    },
] satisfies readonly ReturnType<typeof initializeTrackStripFromSnapshot>[];

function testFermenterAdmission(
    device: Parameters<typeof engineParameterAdmissionRegistry.resolve>[0]
): Readonly<Record<string, number>> {
    return {
        oscEngine: 0,
        eqLowFreq: 100,
        eqHighFreq: 8000,
        delayTime: 375,
        delayFeedback: 0.35,
        chorusRate: 1.2,
        chorusDepth: 0.4,
        phaserRate: 0.5,
        compThreshold: -20,
        unisonDetune: 15,
        unisonSpread: 0.7,
        ksBrightness: 0.7,
        fmRatio1: 1,
        fmRatio2: 2,
        fmRatio3: 3,
        fmRatio4: 4,
        fmLevel1: 1,
        fmLevel2: 0.8,
        fmLevel3: 0.5,
        fmLevel4: 0.3,
        macro0: 0.5,
        ampRelease: device.deviceState === undefined ? 0.3 : 5,
        ...device.parameterValues,
    };
}

engineParameterAdmissionRegistry.configure({ fermenter: testFermenterAdmission });

describe('projectTrackToLiveStrip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.initializeTrackStripFromSnapshot.mockReturnValue({
            acceptance: 'accepted' as const,
            application: 'applied' as const,
            correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
            runtimeRevision: 1,
        });
        mocks.activateExternalPlugin.mockReturnValue(Promise.resolve({ status: 'active' }));
        mocks.soloMode = 'sip';
        mocks.resolveToasterPadBinding.mockReturnValue(undefined);
        mocks.getAllSidechainRoutes.mockReturnValue([]);
        trackStore.set({ tracks: [], selectedTrackId: null });
        applySoloLogic({ resetSavedGains: true, applyActions: false });
    });

    it('projects the current owned track in device-chain order and wires sidechains last', () => {
        const readProjectId = vi.fn(() => undefined);
        hostedPluginProjectIdentity.setProvider(readProjectId);
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        track.gain = 0.75;
        track.pan = -0.25;
        track.outputId = 'master';
        track.sends = [{ busId: 'bus-1', level: 0.4, preFader: true }];
        track.devices = [
            {
                id: 'device-1',
                name: 'Native effect',
                type: 'external-plugin',
                bypassed: true,
                parameterValues: { feedback: 0.6, mix: 0.3 },
                externalPluginId: 'persisted-native-plugin',
                externalInstanceId: 'persisted-native-instance',
                externalStateChunk: 'c2F2ZWQ=',
                externalPluginPortableId: 'clap:com.vendor.native-effect',
            },
        ];
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });
        const bus = createTrack({ id: 'bus-1', name: 'Bus', kind: 'bus' });
        trackStore.set({ tracks: [track, master, bus], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith({
            schemaVersion: 1,
            command: 'initialize-track-strip',
            correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
            nodes: [
                {
                    id: 'audio-1',
                    kind: 'audio',
                    devices: [
                        {
                            id: 'device-1',
                            type: 'external-plugin',
                            externalInstanceId: 'persisted-native-instance',
                            parameterIds: ['feedback', 'mix'],
                        },
                    ],
                },
            ],
            output: { kind: 'output', sourceId: 'audio-1', targetId: 'master' },
            parameters: [],
        });
        expect(mocks.addDeviceToStrip).not.toHaveBeenCalled();
        expect(mocks.setTrackGain).toHaveBeenCalledWith('audio-1', 0.75);
        expect(mocks.setTrackPan).toHaveBeenCalledWith('audio-1', -0.25);
        expect(mocks.setTrackMute).toHaveBeenCalledWith('audio-1', false);
        expect(mocks.activateExternalPlugin).not.toHaveBeenCalled();
        expect(readProjectId).not.toHaveBeenCalled();
        expect(mocks.updateDeviceParam).toHaveBeenNthCalledWith(1, 'audio-1', 'device-1', 'feedback', 0.6);
        expect(mocks.updateDeviceParam).toHaveBeenNthCalledWith(2, 'audio-1', 'device-1', 'mix', 0.3);
        expect(mocks.updateDeviceBypass).toHaveBeenCalledWith('audio-1', 'device-1', true);
        expect(mocks.setSend).toHaveBeenCalledWith('audio-1', 'bus-1', 0.4, true);
        expect(mocks.wireSidechainRoutes.mock.invocationCallOrder[0] ?? 0).toBeGreaterThan(
            mocks.updateDeviceBypass.mock.invocationCallOrder[0] ?? 0
        );

        vi.clearAllMocks();
        projectTrackToLiveStrip({ trackId: track.id, activateDormantExternalPlugins: true });

        expect(readProjectId).toHaveBeenCalledOnce();
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledOnce();
        expect(mocks.addDeviceToStrip).not.toHaveBeenCalled();
        expect(mocks.activateExternalPlugin).toHaveBeenCalledExactlyOnceWith({
            pluginId: 'persisted-native-plugin',
            instanceId: 'persisted-native-instance',
            stateChunk: 'c2F2ZWQ=',
            portableId: 'clap:com.vendor.native-effect',
            pluginName: 'Native effect',
            onLatencyMs: expect.any(Function),
        });

        // The injected latency sink writes under the engine DEVICE id, so the
        // rebuilt strip reports compensation against the same key the removal
        // path clears — not the plugin instance id.
        const activation = mocks.activateExternalPlugin.mock.calls.at(-1)?.[0] as {
            onLatencyMs?: (latencyMs: number) => void;
        };
        activation.onLatencyMs?.(7.25);
        expect(mocks.reportLatency).toHaveBeenCalledWith('device-1', 7.25);

        vi.clearAllMocks();
        mocks.activateExternalPlugin.mockReturnValue(Promise.resolve({ status: 'active' }));
        const onExternalPluginActivation = vi.fn();
        projectTrackToLiveStrip({
            trackId: track.id,
            activateDormantExternalPlugins: true,
            onExternalPluginActivation,
        });
        expect(onExternalPluginActivation).toHaveBeenCalledWith(expect.any(Promise), 'persisted-native-instance');
    });

    it('replays the captured device after initialization replaces the current project projection', () => {
        hostedPluginProjectIdentity.setProvider(() => undefined);
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        const device = {
            id: 'plugin-1',
            name: 'Plugin',
            type: 'external-plugin',
            bypassed: true,
            parameterValues: { cutoff: 2400 },
            externalPluginId: 'captured-plugin',
            externalInstanceId: 'captured-instance',
            externalStateChunk: 'captured-state',
        };
        track.devices = [device];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        mocks.initializeTrackStripFromSnapshot.mockImplementationOnce(() => {
            trackStore.set({
                tracks: [{ ...track, devices: [{ ...device, bypassed: false, parameterValues: { cutoff: 1000 } }] }],
                selectedTrackId: null,
            });
            return {
                acceptance: 'accepted',
                application: 'applied',
                correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
                runtimeRevision: 1,
            };
        });
        const onExternalPluginActivation = vi.fn();

        projectTrackToLiveStrip({
            trackId: track.id,
            activateDormantExternalPlugins: true,
            onExternalPluginActivation,
        });

        expect(mocks.activateExternalPlugin).toHaveBeenCalledExactlyOnceWith({
            pluginId: 'captured-plugin',
            instanceId: 'captured-instance',
            pluginName: 'Plugin',
            stateChunk: 'captured-state',
            onLatencyMs: expect.any(Function),
        });
        expect(mocks.updateDeviceParam).toHaveBeenCalledExactlyOnceWith(track.id, device.id, 'cutoff', 2400);
        expect(mocks.updateDeviceBypass).toHaveBeenCalledExactlyOnceWith(track.id, device.id, true);
        const replayOrder = [
            mocks.activateExternalPlugin,
            onExternalPluginActivation,
            mocks.updateDeviceParam,
            mocks.updateDeviceBypass,
            mocks.wireSidechainRoutes,
        ].map((call) => call.mock.invocationCallOrder[0]);
        expect(replayOrder).toEqual([...replayOrder].sort((left, right) => (left ?? 0) - (right ?? 0)));
    });

    it('replays controls only for the Crumbs slots admitted for this root', () => {
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        track.devices = [
            {
                id: 'retired',
                name: 'Retired',
                type: 'builtin-crumbs',
                bypassed: true,
                parameterValues: { attack: 0.2 },
            },
            { id: 'live', name: 'Live', type: 'builtin-crumbs', bypassed: false, parameterValues: { attack: 0.5 } },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        projectTrackToLiveStrip({ mode: 'retired-crumbs', trackId: track.id, token: Symbol('root') });
        expect(mocks.updateDeviceParam.mock.calls).toEqual([[track.id, 'retired', 'attack', 0.2]]);
        expect(mocks.updateDeviceBypass.mock.calls).toEqual([[track.id, 'retired', true]]);
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('projects only the current device controls without rebuilding or changing the strip', () => {
        hostedPluginProjectIdentity.setProvider(() => undefined);
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        track.sends = [{ busId: 'bus-1', level: 0.4, preFader: true }];
        track.devices = [
            {
                id: 'plugin-1',
                name: 'Plugin',
                type: 'external-plugin',
                bypassed: true,
                parameterValues: { cutoff: 1000 },
                externalPluginId: 'current-plugin',
                externalInstanceId: 'current-instance',
                externalStateChunk: 'current-state',
            },
            { id: 'other-device', name: 'Other', type: 'delay', bypassed: false, parameterValues: { mix: 0.5 } },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        const onExternalPluginActivation = vi.fn();

        const result = projectTrackToLiveStrip({
            mode: 'device-controls',
            trackId: track.id,
            deviceId: 'plugin-1',
            activateDormantExternalPlugins: true,
            onExternalPluginActivation,
        });

        expect(result).toBeUndefined();
        expect(mocks.activateExternalPlugin).toHaveBeenCalledExactlyOnceWith({
            pluginId: 'current-plugin',
            instanceId: 'current-instance',
            pluginName: 'Plugin',
            stateChunk: 'current-state',
            onLatencyMs: expect.any(Function),
        });
        expect(onExternalPluginActivation).toHaveBeenCalledWith(expect.any(Promise), 'current-instance');
        expect(mocks.updateDeviceParam.mock.calls).toEqual([[track.id, 'plugin-1', 'cutoff', 1000]]);
        expect(mocks.updateDeviceBypass.mock.calls).toEqual([[track.id, 'plugin-1', true]]);
        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.addDeviceToStrip).not.toHaveBeenCalled();
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.setTrackPan).not.toHaveBeenCalled();
        expect(mocks.setTrackMute).not.toHaveBeenCalled();
        expect(mocks.setTrackSoloGate).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks).toEqual([track]);
    });

    it('replays a Fermenter without stored values from the panel defaults', () => {
        const track = createTrack({ id: 'midi-1', name: 'Synth', kind: 'midi' });
        track.devices = [
            {
                id: 'fermenter-1',
                name: 'Fermenter',
                type: 'fermenter',
                bypassed: false,
                parameterValues: {},
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            expect(call[0]).toBe(track.id);
            expect(call[1]).toBe('fermenter-1');
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('oscEngine')).toBe(0);
        expect(replayed.get('eqLowFreq')).toBe(100);
        expect(replayed.get('eqHighFreq')).toBe(8000);
        expect(replayed.get('delayTime')).toBe(375);
        expect(replayed.get('delayFeedback')).toBe(0.35);
        expect(replayed.get('chorusRate')).toBe(1.2);
        expect(replayed.get('chorusDepth')).toBe(0.4);
        expect(replayed.get('phaserRate')).toBe(0.5);
        expect(replayed.get('compThreshold')).toBe(-20);
        expect(replayed.get('unisonDetune')).toBe(15);
        expect(replayed.get('unisonSpread')).toBe(0.7);
        expect(replayed.get('ksBrightness')).toBe(0.7);
        expect(replayed.get('fmRatio1')).toBe(1);
        expect(replayed.get('fmRatio2')).toBe(2);
        expect(replayed.get('fmRatio3')).toBe(3);
        expect(replayed.get('fmRatio4')).toBe(4);
        expect(replayed.get('fmLevel1')).toBe(1);
        expect(replayed.get('fmLevel2')).toBe(0.8);
        expect(replayed.get('fmLevel3')).toBe(0.5);
        expect(replayed.get('fmLevel4')).toBe(0.3);
        expect(replayed.get('macro0')).toBe(0.5);
    });

    it('replays explicit stored Fermenter values over the panel defaults', () => {
        const track = createTrack({ id: 'midi-1', name: 'Synth', kind: 'midi' });
        track.devices = [
            {
                id: 'fermenter-1',
                name: 'Fermenter',
                type: 'fermenter',
                bypassed: false,
                parameterValues: { eqLowFreq: 240, delayTime: 500, macro2: 0.75 },
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            expect(call[0]).toBe(track.id);
            expect(call[1]).toBe('fermenter-1');
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('eqLowFreq')).toBe(240);
        expect(replayed.get('delayTime')).toBe(500);
        expect(replayed.get('macro2')).toBe(0.75);
        expect(replayed.get('eqHighFreq')).toBe(8000);
    });

    it('replays a Fermenter snapshot and stored override from the whole device', () => {
        const track = createTrack({ id: 'midi-1', name: 'Synth', kind: 'midi' });
        track.devices = [
            {
                id: 'fermenter-1',
                name: 'Fermenter',
                type: 'fermenter',
                bypassed: false,
                parameterValues: { eqLowFreq: 240 },
                deviceState: { version: 1, data: { patch: { version: 1 } } },
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        const replayed = new Map<string, number>();
        for (const call of mocks.updateDeviceParam.mock.calls) {
            expect(call[0]).toBe(track.id);
            expect(call[1]).toBe('fermenter-1');
            replayed.set(call[2], call[3]);
        }
        expect(replayed.get('ampRelease')).toBe(5);
        expect(replayed.get('eqLowFreq')).toBe(240);
        expect(replayed.get('eqHighFreq')).toBe(8000);
    });

    it.each([
        'missing-device',
        'other-owner',
        'duplicate-device',
        'duplicate-owner',
        'dormant-owner',
        'ineligible-owner',
    ])('refuses device-controls projection for %s', (state) => {
        const track = createTrack({ id: 'owner', name: 'Owner', kind: 'audio' });
        const other = createTrack({ id: 'other', name: 'Other', kind: 'audio' });
        const device = { id: 'device', name: 'Delay', type: 'delay', bypassed: false, parameterValues: { mix: 0.5 } };
        track.devices = [device];
        const tracks = [track, other];
        if (state === 'missing-device') {
            track.devices = [];
        } else if (state === 'other-owner') {
            track.devices = [];
            other.devices = [device];
        } else if (state === 'duplicate-device') {
            other.devices = [device];
        } else if (state === 'duplicate-owner') {
            other.id = track.id;
        } else if (state === 'dormant-owner') {
            track.kind = 'folder';
        } else {
            Object.defineProperty(track, 'kind', { value: 'vca' });
        }
        trackStore.set({ tracks, selectedTrackId: null });

        projectTrackToLiveStrip({ mode: 'device-controls', trackId: track.id, deviceId: device.id });

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.activateExternalPlugin).not.toHaveBeenCalled();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(mocks.updateDeviceBypass).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('keeps solo-safe and solo-bus upstream tracks audible while muting unrelated tracks', () => {
        const target = createTrack({ id: 'target', name: 'Target', kind: 'audio' });
        const soloedBus = createTrack({ id: 'bus', name: 'Bus', kind: 'bus' });
        soloedBus.soloed = true;
        const source = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
        source.outputId = soloedBus.id;
        const safe = createTrack({ id: 'safe', name: 'Safe', kind: 'audio' });
        safe.soloSafe = true;
        trackStore.set({ tracks: [target, soloedBus, source, safe], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: target.id, deferSidechainWiring: true });
        projectTrackToLiveStrip({ trackId: source.id, deferSidechainWiring: true });
        projectTrackToLiveStrip({ trackId: safe.id, deferSidechainWiring: true });

        expect(mocks.setTrackMute.mock.calls).toEqual([
            ['target', true],
            ['source', false],
            ['safe', false],
        ]);
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('ignores a soloed ambiguous owner when projecting a unique live strip', () => {
        const first = createTrack({ id: 'duplicate', name: 'First', kind: 'audio' });
        first.soloed = true;
        const second = createTrack({ id: 'duplicate', name: 'Second', kind: 'audio' });
        const unique = createTrack({ id: 'unique', name: 'Unique', kind: 'audio' });
        trackStore.set({ tracks: [first, second, unique], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: unique.id });

        expect(mocks.setTrackMute).toHaveBeenCalledWith(unique.id, false);
    });

    it('restores authoritative gain after a persisted PFL solo is cleared', () => {
        mocks.soloMode = 'pfl';
        const soloed = createTrack({ id: 'soloed', name: 'Soloed', kind: 'audio' });
        soloed.gain = 0.4;
        soloed.muted = true;
        soloed.soloed = true;
        trackStore.set({ tracks: [soloed], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: soloed.id });
        trackStore.set({ tracks: [{ ...soloed, soloed: false }], selectedTrackId: null });
        applySoloLogic();

        expect(mocks.setTrackGain.mock.calls).toEqual([
            ['soloed', 0.4],
            ['soloed', 1],
            ['soloed', 0.4],
        ]);
        expect(mocks.setTrackMute).toHaveBeenCalledWith('soloed', false);
        // FX-8 — projecting a strip also settles its solo gate, so a strip built
        // while a solo is up starts closed instead of leaking into return buses.
        // Here the only track is the soloed one, so it is never gated.
        expect(mocks.setTrackSoloGate).toHaveBeenCalledWith('soloed', false);
    });

    it('resets saved PFL gain state at project startup without runtime writes', () => {
        mocks.soloMode = 'pfl';
        const oldTrack = createTrack({ id: 'shared-id', name: 'Old', kind: 'audio' });
        oldTrack.gain = 0.4;
        oldTrack.soloed = true;
        trackStore.set({ tracks: [oldTrack], selectedTrackId: null });
        applySoloLogic();
        vi.clearAllMocks();
        const newTrack = { ...oldTrack, name: 'New', gain: 0.8, soloed: false };
        trackStore.set({ tracks: [newTrack], selectedTrackId: null });

        applySoloLogic({ resetSavedGains: true, applyActions: false });

        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.setTrackMute).not.toHaveBeenCalled();
    });

    it('refuses ambiguous track ownership', () => {
        const first = createTrack({ id: 'duplicate', name: 'First', kind: 'audio' });
        const second = createTrack({ id: 'duplicate', name: 'Second', kind: 'audio' });
        first.devices = [{ id: 'shared', name: 'First', type: 'delay', bypassed: false, parameterValues: {} }];
        second.devices = [{ id: 'shared', name: 'Second', type: 'delay', bypassed: false, parameterValues: {} }];
        trackStore.set({ tracks: [first, second], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: 'duplicate' });

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.addDeviceToStrip).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('does not project a device with ambiguous ownership', () => {
        const owner = createTrack({ id: 'owner', name: 'Owner', kind: 'audio' });
        const other = createTrack({ id: 'other', name: 'Other', kind: 'audio' });
        owner.devices = [{ id: 'shared', name: 'First', type: 'delay', bypassed: false, parameterValues: {} }];
        other.devices = [{ id: 'shared', name: 'Second', type: 'delay', bypassed: false, parameterValues: {} }];
        trackStore.set({ tracks: [owner, other], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: owner.id });

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.addDeviceToStrip).not.toHaveBeenCalled();
    });

    it('replays a crust record style before algorithm so the exact pick lands last', () => {
        // Wrong-ordered records already exist: `persistDeviceParam` appends, so
        // a crust written before the style/algorithm contract carries
        // `algorithm` first. Both names write the engine's single algorithm
        // slot — record-order replay ran the eight-way pick first and let the
        // three-way style pick overwrite it (issue #4135).
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        track.devices = [
            {
                id: 'crust-1',
                name: 'Crust',
                type: 'crust',
                bypassed: false,
                parameterValues: { algorithm: 6, style: 2, gain: 3 },
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        expect(mocks.updateDeviceParam.mock.calls).toEqual([
            ['audio-1', 'crust-1', 'style', 2],
            ['audio-1', 'crust-1', 'algorithm', 6],
            ['audio-1', 'crust-1', 'gain', 3],
        ]);
    });

    it('keeps MIDI-only Yeast out of the audio graph and predecessor order', () => {
        const track = createTrack({ id: 'midi-1', name: 'MIDI', kind: 'midi' });
        track.devices = [
            { id: 'filter-1', name: 'Filter', type: 'filter', bypassed: false, parameterValues: { cutoff: 0.6 } },
            { id: 'yeast-1', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: { chance: 0.75 } },
            { id: 'delay-1', name: 'Delay', type: 'delay', bypassed: false, parameterValues: { mix: 0.4 } },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                nodes: [
                    expect.objectContaining({
                        devices: [
                            { id: 'filter-1', type: 'filter', parameterIds: ['cutoff'] },
                            { id: 'delay-1', type: 'delay', parameterIds: ['mix'] },
                        ],
                    }),
                ],
            })
        );
        expect(mocks.updateDeviceParam.mock.calls).toEqual([
            ['midi-1', 'filter-1', 'cutoff', 0.6],
            ['midi-1', 'delay-1', 'mix', 0.4],
        ]);
        expect(mocks.updateDeviceBypass.mock.calls).toEqual([
            ['midi-1', 'filter-1', false],
            ['midi-1', 'delay-1', false],
        ]);
    });

    it('projects a Toaster folder but leaves an ordinary folder dormant', () => {
        const dormant = createTrack({ id: 'folder', name: 'Folder', kind: 'folder' });
        const toaster = createTrack({ id: 'toaster', name: 'Toaster', kind: 'folder' });
        toaster.devices = [
            { id: 'toaster-device', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
        ];
        trackStore.set({ tracks: [dormant, toaster], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: dormant.id });
        projectTrackToLiveStrip({ trackId: toaster.id });

        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledOnce();
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                nodes: [
                    expect.objectContaining({
                        id: toaster.id,
                        devices: [
                            {
                                id: 'toaster-device',
                                type: 'toaster',
                                parameterIds: ['delayMix', 'masterGain', 'reverbMix', 'swing'],
                            },
                        ],
                    }),
                ],
            })
        );
    });

    it.each(initializationFailureResults)(
        'returns the exact initialization outcome and stops later projection effects',
        (initializationResult) => {
            const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
            track.devices = [
                { id: 'delay-1', name: 'Delay', type: 'delay', bypassed: false, parameterValues: { mix: 0.4 } },
            ];
            trackStore.set({ tracks: [track], selectedTrackId: null });
            mocks.initializeTrackStripFromSnapshot.mockReturnValue(initializationResult);

            const result = projectTrackToLiveStrip({ trackId: track.id });

            expect(result).toBe(initializationResult);
            expect(mocks.setTrackGain).not.toHaveBeenCalled();
            expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
            expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
        }
    );

    it('projects Toaster pad ownership independently from the audible output', () => {
        const toaster = createTrack({ id: 'toaster', name: 'Toaster', kind: 'folder' });
        toaster.devices = [
            { id: 'toaster-device', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
        ];
        const firstPad = createTrack({ id: 'pad-1', name: 'Pad 1', kind: 'audio' });
        firstPad.parentId = toaster.id;
        const routedPad = createTrack({ id: 'pad-2', name: 'Pad 2', kind: 'audio' });
        routedPad.parentId = toaster.id;
        routedPad.outputId = 'return-bus';
        mocks.resolveToasterPadBinding.mockReturnValue({ toasterParentTrackId: toaster.id, padIndex: 1 });
        trackStore.set({ tracks: [toaster, firstPad, routedPad], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: routedPad.id });

        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                output: {
                    kind: 'output',
                    sourceId: routedPad.id,
                    targetId: 'return-bus',
                    padBinding: { toasterParentTrackId: toaster.id, padIndex: 1 },
                },
            })
        );
    });

    it('skips resolved routing targets that cannot own audio endpoints', () => {
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        const vca = createTrack({ id: 'vca-1', name: 'VCA', kind: 'audio' });
        Object.defineProperty(vca, 'kind', { value: 'vca' });
        track.outputId = vca.id;
        track.sends = [{ busId: vca.id, level: 0.5, preFader: false }];
        trackStore.set({ tracks: [track, vca], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
    });

    it('skips output and send wiring when the routing endpoint is ambiguous', () => {
        // Two tracks share the output id: acceptsRoutingEndpoint cannot pick a
        // unique owner, so neither the output nor the send is wired.
        const track = createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' });
        const firstMaster = createTrack({ id: 'master', name: 'First', kind: 'master' });
        const secondMaster = createTrack({ id: 'master', name: 'Second', kind: 'master' });
        track.outputId = firstMaster.id;
        track.sends = [{ busId: firstMaster.id, level: 0.5, preFader: false }];
        trackStore.set({ tracks: [track, firstMaster, secondMaster], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
    });

    it('is a no-op when the track store has not loaded', () => {
        trackStore.set(null);

        projectTrackToLiveStrip({ trackId: 'audio-1' });

        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
    });

    it('replays crust device parameters with style before algorithm', () => {
        const track = createTrack({ id: 'audio-1', name: 'Audio 1', kind: 'audio' });
        track.devices = [
            {
                id: 'crust-1',
                name: 'Crust',
                type: 'crust',
                bypassed: false,
                parameterValues: { algorithm: 6, style: 2 },
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });

        projectTrackToLiveStrip({ trackId: track.id });

        expect(mocks.updateDeviceParam.mock.calls).toEqual([
            ['audio-1', 'crust-1', 'style', 2],
            ['audio-1', 'crust-1', 'algorithm', 6],
        ]);
    });

    it('defers sends and sidechains while replaying controls and native activation exactly once', () => {
        let projectId = 'settled-project';
        hostedPluginProjectIdentity.setProvider(() => projectId);
        const track = createTrack({ id: 'audio', name: 'Audio', kind: 'audio' });
        track.devices = [
            {
                id: 'plugin',
                type: 'external-plugin',
                name: 'Plugin',
                bypassed: true,
                parameterValues: { mix: 0.5 },
                externalPluginId: 'plugin-id',
                externalInstanceId: 'instance-id',
            },
        ];
        track.sends = [{ busId: 'missing-compatible-target', level: 0.4, preFader: true }];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        const activation = Promise.resolve({ status: 'active' as const });
        mocks.activateExternalPlugin.mockReturnValue(activation);
        const onExternalPluginActivation = vi.fn();
        expect(
            projectTrackToLiveStrip({
                trackId: track.id,
                deferSends: true,
                deferSidechainWiring: true,
                activateDormantExternalPlugins: true,
                onExternalPluginActivation,
            })
        ).toMatchObject({ acceptance: 'accepted', application: 'applied' });
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
        expect(projectTrackToLiveStrip({ mode: 'sends', trackId: track.id })).toEqual({ status: 'projected' });
        expect(mocks.setSend).toHaveBeenCalledExactlyOnceWith(track.id, 'missing-compatible-target', 0.4, true);
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledOnce();
        expect(mocks.setTrackGain).toHaveBeenCalledOnce();
        expect(mocks.setTrackPan).toHaveBeenCalledOnce();
        expect(mocks.updateDeviceParam).toHaveBeenCalledExactlyOnceWith(track.id, 'plugin', 'mix', 0.5);
        expect(mocks.updateDeviceBypass).toHaveBeenCalledExactlyOnceWith(track.id, 'plugin', true);
        expect(mocks.activateExternalPlugin).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                pluginId: 'plugin-id',
                instanceId: 'instance-id',
                reloadIdentity: { projectId: 'settled-project', deviceId: 'plugin', isCurrent: expect.any(Function) },
            })
        );
        const authority = mocks.activateExternalPlugin.mock.calls[0]?.[0].reloadIdentity?.isCurrent;
        expect(authority?.()).toBe(true);
        projectId = 'other-project';
        expect(authority?.()).toBe(false);
        expect(onExternalPluginActivation).toHaveBeenCalledExactlyOnceWith(activation, 'instance-id');
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('projects only current sends without strip, device, solo or native activation writes', () => {
        const track = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
        track.sends = [{ busId: 'bus', level: 0.25, preFader: false }];
        track.devices = [
            {
                id: 'plugin',
                type: 'external-plugin',
                name: 'Plugin',
                bypassed: true,
                parameterValues: { mix: 0.5 },
                externalPluginId: 'plugin-id',
                externalInstanceId: 'instance-id',
            },
        ];
        trackStore.set({ tracks: [track], selectedTrackId: null });
        expect(projectTrackToLiveStrip({ mode: 'sends', trackId: track.id })).toEqual({ status: 'projected' });
        expect(mocks.setSend).toHaveBeenCalledExactlyOnceWith(track.id, 'bus', 0.25, false);
        for (const method of [
            mocks.initializeTrackStripFromSnapshot,
            mocks.setTrackGain,
            mocks.setTrackPan,
            mocks.setTrackMute,
            mocks.setTrackSoloGate,
            mocks.updateDeviceParam,
            mocks.updateDeviceBypass,
            mocks.activateExternalPlugin,
            mocks.wireSidechainRoutes,
        ]) {
            expect(method).not.toHaveBeenCalled();
        }
    });

    it.each(['missing', 'duplicate', 'folder', 'vca'] as const)('rejects send projection for a %s source', (state) => {
        const track = createTrack({ id: 'source', name: 'Source', kind: state === 'folder' ? 'folder' : 'audio' });
        if (state === 'vca') {
            Object.defineProperty(track, 'kind', { value: 'vca' });
        }
        track.sends = [{ busId: 'bus', level: 0.5, preFader: false }];
        const tracks: Array<typeof track> = [];
        if (state !== 'missing') {
            tracks.push(track);
        }
        if (state === 'duplicate') {
            tracks.push({ ...track, name: 'Duplicate source owner' });
        }
        trackStore.set({ tracks, selectedTrackId: null });
        expect(projectTrackToLiveStrip({ mode: 'sends', trackId: track.id }).status).toBe('rejected');
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
    });

    it('rejects send projection when project tracks are unavailable', () => {
        trackStore.set(null);
        expect(projectTrackToLiveStrip({ mode: 'sends', trackId: 'source' })).toEqual({
            status: 'rejected',
            reason: 'Project tracks are unavailable',
        });
        expect(mocks.setSend).not.toHaveBeenCalled();
    });

    it.each(['duplicate', 'vca'] as const)(
        'retains canonical %s send-target admission in the send-only phase',
        (state) => {
            const source = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
            const target = createTrack({ id: 'target', name: 'Target', kind: 'bus' });
            if (state === 'vca') {
                Object.defineProperty(target, 'kind', { value: 'vca' });
            }
            source.sends = [{ busId: target.id, level: 0.5, preFader: true }];
            const tracks = [source, target];
            if (state === 'duplicate') {
                tracks.push({ ...target, name: 'Duplicate target owner' });
            }
            trackStore.set({ tracks, selectedTrackId: null });
            expect(projectTrackToLiveStrip({ mode: 'sends', trackId: source.id })).toEqual({ status: 'projected' });
            expect(mocks.setSend).not.toHaveBeenCalled();
        }
    );
    it.each(['strip', 'sends'] as const)('refuses persisted feedback in %s mode before any runtime write', (mode) => {
        const source = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
        const target = createTrack({ id: 'bus', name: 'Bus', kind: 'bus' });
        source.outputId = target.id;
        target.sends = [{ busId: source.id, level: 0.4, preFader: false }];
        trackStore.set({ tracks: [source, target], selectedTrackId: null });
        if (mode === 'sends') {
            expect(projectTrackToLiveStrip({ mode, trackId: source.id })).toEqual({
                status: 'rejected',
                reason: 'Persisted live routing contains a routing cycle',
            });
        } else {
            expect(projectTrackToLiveStrip({ trackId: source.id })).toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'Persisted live routing contains a routing cycle',
            });
        }
        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
        expect(mocks.setTrackGain).not.toHaveBeenCalled();
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it.each(['strip', 'sends'] as const)('ignores orphan sidechain metadata in %s admission', (mode) => {
        const first = createTrack({ id: 'first', name: 'First', kind: 'bus' });
        const later = createTrack({ id: 'later', name: 'Later', kind: 'bus' });
        first.outputId = later.id;
        trackStore.set({ tracks: [first, later], selectedTrackId: null });
        mocks.getAllSidechainRoutes.mockReturnValue([
            {
                id: 'orphan',
                sourceTrackId: later.id,
                targetTrackId: first.id,
                targetDeviceId: 'absent',
                targetParameterId: 'threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ]);
        if (mode === 'sends') {
            expect(projectTrackToLiveStrip({ mode, trackId: first.id })).toEqual({ status: 'projected' });
        } else {
            expect(projectTrackToLiveStrip({ trackId: first.id })).toMatchObject({
                acceptance: 'accepted',
                application: 'applied',
            });
        }
    });

    it.each(['strip', 'sends'] as const)('still rejects supported sidechain feedback in %s admission', (mode) => {
        const first = createTrack({ id: 'first', name: 'First', kind: 'bus' });
        const later = createTrack({ id: 'later', name: 'Later', kind: 'bus' });
        first.outputId = later.id;
        first.devices = [
            {
                id: 'detector',
                name: 'Detector',
                type: 'builtin-sidechain-compressor',
                bypassed: true,
                parameterValues: {},
            },
        ];
        trackStore.set({ tracks: [first, later], selectedTrackId: null });
        mocks.getAllSidechainRoutes.mockReturnValue([
            {
                id: 'feedback',
                sourceTrackId: later.id,
                targetTrackId: first.id,
                targetDeviceId: 'detector',
                targetParameterId: 'threshold',
                gain: 1,
                tap: 'pre-fader',
            },
        ]);
        if (mode === 'sends') {
            expect(projectTrackToLiveStrip({ mode, trackId: first.id })).toEqual({
                status: 'rejected',
                reason: 'Persisted live routing contains a routing cycle',
            });
        } else {
            expect(projectTrackToLiveStrip({ trackId: first.id })).toMatchObject({
                acceptance: 'rejected',
                application: 'not-applied',
            });
        }
        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('keeps captured device-control replay independent from routing admission', () => {
        const source = createTrack({ id: 'source', name: 'Source', kind: 'audio' });
        const target = createTrack({ id: 'bus', name: 'Bus', kind: 'bus' });
        source.devices = [
            {
                id: 'eq',
                name: 'EQ',
                type: 'builtin-eq',
                bypassed: false,
                parameterValues: { 'eq-low-gain': 2 },
            },
        ];
        source.outputId = target.id;
        target.sends = [{ busId: source.id, level: 0.4, preFader: false }];
        trackStore.set({ tracks: [source, target], selectedTrackId: null });
        projectTrackToLiveStrip({ mode: 'device-controls', trackId: source.id, deviceId: 'eq' });
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith(source.id, 'eq', 'eq-low-gain', 2);
        expect(mocks.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(mocks.setSend).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it.each(['builtin-synth', 'drum-kit'])('initializes source and routed target without %s nodes', (type) => {
        const source = createTrack({ id: 'midi', name: 'MIDI', kind: 'midi' });
        source.devices = [{ id: 'source-instrument', type, name: 'Instrument', bypassed: false, parameterValues: {} }];
        source.outputId = 'return';
        const target = createTrack({ id: 'return', name: 'Return', kind: 'bus' });
        target.devices = [{ id: 'target-instrument', type, name: 'Instrument', bypassed: false, parameterValues: {} }];
        trackStore.set({ tracks: [source, target], selectedTrackId: source.id });
        projectTrackToLiveStrip({ trackId: source.id });
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({
                nodes: [
                    { id: 'midi', kind: 'midi', devices: [] },
                    { id: 'return', kind: 'bus', devices: [] },
                ],
            })
        );
        expect(trackStore.value?.tracks.map((track) => track.devices[0]?.type)).toEqual([type, type]);
    });
});
