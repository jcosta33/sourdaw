import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';

import { ensureTrackStrips } from '../ensureTrackStrips';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

type TrackStoreSubscribe = (typeof import('#/modules/Arrangement/stores'))['trackStore']['subscribe'];

const mocks = vi.hoisted(() => ({
    trackStoreValue: { value: null as TrackStoreState | null },
    ensureTrackStrip: vi.fn(),
    setTrackOutput: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    addDeviceToStrip: vi.fn(),
    updateDeviceParam: vi.fn(),
    ensureBusStrip: vi.fn(),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    wireSidechainRoutes: vi.fn(),
    projectTrackToLiveStrip: vi.fn(),
    applySoloLogic: vi.fn(),
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: mocks.projectTrackToLiveStrip,
    applySoloLogic: mocks.applySoloLogic,
}));

// Mock the barrel re-exports but satisfy the markerStore etc. if needed by other components
vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        readSoloWithheldPadTrackIds: actual.readSoloWithheldPadTrackIds,
        readSoloPadWithholding: actual.readSoloPadWithholding,
        findActiveVcaTrack: vi.fn(),
        getHeldClips: actual.getHeldClips,
        sanitizeTrackSnapshot: (value: unknown) => value,
        isFrozenTrackRefusingRecording: actual.isFrozenTrackRefusingRecording,
        clampDeviceParamWrite: actual.clampDeviceParamWrite,
        clipHasActiveGainEnvelope: actual.clipHasActiveGainEnvelope,
        deriveEffectiveAudibility: actual.deriveEffectiveAudibility,
        deriveVcaMultiplier: actual.deriveVcaMultiplier,
        gainEnvelopeStore: actual.gainEnvelopeStore,
        getGainEnvelopeSeries: actual.getGainEnvelopeSeries,
        soloModeStore: actual.soloModeStore,
        vcaGroupStore: actual.vcaGroupStore,
        activeRecordingRef: { current: [] },
        readMusicalRangeInputs: vi.fn(() => []),
        readMusicalRange: vi.fn(),
        getTrackEligibility: (kind: string | undefined) => ({
            acceptsRoutingEndpoint: kind !== undefined && ['audio', 'midi', 'bus', 'master', 'folder'].includes(kind),
            createsLiveStrip: kind !== 'folder' && kind !== 'vca' && kind !== undefined,
        }),
        shouldCreateLiveTrackStrip: (track: { kind: string | undefined; devices: readonly { type: string }[] }) => {
            if (track.kind !== 'folder') {
                return track.kind !== 'vca' && track.kind !== undefined;
            }
            return track.devices.some((device) => device.type === 'toaster');
        },
        trackStore: {
            get value() {
                return mocks.trackStoreValue.value;
            },
            subscribe: vi.fn<TrackStoreSubscribe>((_callback) => () => {}),
        },
        adjustmentLayerStore: { value: null },
        resolveEligibleClipWriteTarget: vi.fn<
            typeof import('#/modules/Arrangement/stores').resolveEligibleClipWriteTarget
        >(() => {
            throw new Error('Unexpected clip write target lookup in this fixture');
        }),
        resolveEligibleDeviceWriteTarget: (deviceId: string) => {
            const track = mocks.trackStoreValue.value?.tracks.find((candidate) =>
                candidate.devices.some((device) => device.id === deviceId)
            );
            if (!track) {
                return { status: 'missing' };
            }
            return { status: 'eligible', trackId: track.id, deviceId };
        },
        markerStore: { value: { markers: [], sections: [] } },
        chordTrackStore: { value: {} },
        scratchPadStore: { value: {} },
        takeLaneStore: { value: {} },
        persistDeviceParam: vi.fn(),
        warpStateStore: { value: null },
        getWarpState: vi.fn<typeof import('#/modules/Arrangement/stores').getWarpState>(() => ({
            enabled: false,
            markers: [],
            stretchMode: 'repitch',
            originalTempo: null,
        })),
        getStoredWarpState: vi.fn<typeof import('#/modules/Arrangement/stores').getStoredWarpState>(() => undefined),
        setWarpState: vi.fn<typeof import('#/modules/Arrangement/stores').setWarpState>(() => {
            throw new Error('Unexpected warp-state mutation in this fixture');
        }),
        addWarpMarker: vi.fn<typeof import('#/modules/Arrangement/stores').addWarpMarker>(() => {
            throw new Error('Unexpected warp-marker mutation in this fixture');
        }),
    };
});

// Mock AudioEngine use cases
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        ensureTrackStrip: mocks.ensureTrackStrip,
        setTrackOutput: mocks.setTrackOutput,
        setTrackGain: mocks.setTrackGain,
        setTrackPan: mocks.setTrackPan,
        setTrackMute: mocks.setTrackMute,
        addDeviceToStrip: mocks.addDeviceToStrip,
        updateDeviceParam: mocks.updateDeviceParam,
        resumeEngine: vi.fn(),
        getAudioContext: vi.fn(),
        stopAllScheduled: vi.fn(),
        resetMidiState: vi.fn(),
        scheduleClick: vi.fn(),
        startAudioRecording: vi.fn(),
        stopAudioRecording: vi.fn(),
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});

// Mock Routing use cases
vi.mock('#/modules/Routing/useCases', () => ({
    ensureBusStrip: mocks.ensureBusStrip,
    setBusGain: mocks.setBusGain,
    setSend: mocks.setSend,
    wireSidechainRoutes: mocks.wireSidechainRoutes,
    addSidechainRouteSnapshot: vi.fn(),
    readSidechainRouteSnapshot: vi.fn(),
    getAllSidechainRoutes: vi.fn(),
    getSidechainRoutesForTrack: vi.fn(),
    hydrateSidechainRoutes: vi.fn(),
    removeSend: vi.fn(),
    removeSidechainRoute: vi.fn(),
    removeSidechainRouteSnapshot: vi.fn(),
    restoreSidechainRoutes: vi.fn(),
}));

describe('ensureTrackStrips', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectTrackToLiveStrip.mockImplementation((input: { mode?: string }) => {
            if (input.mode === 'sends') {
                return { status: 'projected' };
            }
            return {
                acceptance: 'accepted',
                application: 'applied',
                correlation: { appRevision: 1, projectRevision: 'project-1' },
                runtimeRevision: 1,
            };
        });
    });

    it('bootstraps tracks and their components in the engine', () => {
        mocks.trackStoreValue.value = {
            selectedTrackId: null,
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 't1', kind: 'audio' }),
                    gain: 0.8,
                    pan: -10,
                    muted: false,
                    soloed: false,
                    outputId: 'main',
                    devices: [
                        { id: 'd1', name: 'reverb', type: 'reverb', bypassed: false, parameterValues: { room: 0.5 } },
                    ],
                    sends: [{ busId: 'b1', level: 0.1, preFader: false }],
                },
                {
                    ...createTrack({ id: 'b1', name: 'b1', kind: 'bus' }),
                    gain: 1.0,
                    pan: 0,
                    muted: false,
                    soloed: false,
                    outputId: 'main',
                    devices: [],
                    sends: [],
                },
            ],
        };

        ensureTrackStrips();

        expect(mocks.ensureBusStrip).toHaveBeenCalledWith('b1');
        expect(mocks.applySoloLogic).toHaveBeenCalledWith({ resetSavedGains: true, applyActions: false });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(1, {
            trackId: 't1',
            deferSidechainWiring: true,
            deferSends: true,
            activateDormantExternalPlugins: true,
        });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenNthCalledWith(2, {
            trackId: 'b1',
            deferSidechainWiring: true,
            deferSends: true,
            activateDormantExternalPlugins: true,
        });
    });

    it('initializes output owners before their dependent Toaster strips without empty-strip publication', () => {
        const toasterFolder = createTrack({ id: 'toaster-folder', name: 'Toaster Kit', kind: 'folder' });
        const ordinaryFolder = createTrack({ id: 'ordinary-folder', name: 'Group', kind: 'folder' });
        const effectsBus = createTrack({ id: 'effects-bus', name: 'Effects', kind: 'bus' });
        const masterTrack = createTrack({ id: 'master-track', name: 'Master', kind: 'master' });
        toasterFolder.outputId = masterTrack.id;
        effectsBus.outputId = masterTrack.id;
        masterTrack.outputId = 'hw_out';
        toasterFolder.devices = [
            {
                id: 'toaster-device',
                name: 'Toaster',
                type: 'toaster',
                bypassed: false,
                parameterValues: {},
            },
        ];
        const children = Array.from({ length: 16 }, (_, padIndex) => {
            const child = createTrack({
                id: `toaster-pad-${padIndex}`,
                name: `Pad ${padIndex + 1}`,
                kind: 'midi',
                parentId: toasterFolder.id,
            });
            child.devices = [];
            child.outputId = toasterFolder.id;
            return child;
        });
        children[0]!.sends = [{ busId: effectsBus.id, level: 0.25, preFader: false }];
        mocks.trackStoreValue.value = {
            selectedTrackId: toasterFolder.id,
            tracks: [...children, ordinaryFolder, toasterFolder, effectsBus, masterTrack],
        };
        const initializationTrackIds = [
            masterTrack.id,
            toasterFolder.id,
            ...children.map((child) => child.id),
            effectsBus.id,
        ];

        function expectReconstruction(): void {
            expect(mocks.ensureTrackStrip).not.toHaveBeenCalled();
            expect(mocks.projectTrackToLiveStrip.mock.calls).toEqual([
                ...initializationTrackIds.map((trackId) => [
                    { trackId, deferSidechainWiring: true, deferSends: true, activateDormantExternalPlugins: true },
                ]),
                ...[...children, toasterFolder, effectsBus, masterTrack].map((track) => [
                    { mode: 'sends', trackId: track.id },
                ]),
            ]);
            expect(mocks.wireSidechainRoutes).toHaveBeenCalledTimes(1);

            const lastInitialization =
                mocks.projectTrackToLiveStrip.mock.invocationCallOrder[initializationTrackIds.length - 1];
            const firstSend = mocks.projectTrackToLiveStrip.mock.invocationCallOrder[initializationTrackIds.length];
            expect(lastInitialization).toBeLessThan(Math.min(...mocks.ensureBusStrip.mock.invocationCallOrder));
            expect(Math.max(...mocks.ensureBusStrip.mock.invocationCallOrder)).toBeLessThan(firstSend ?? 0);
            expect(mocks.setBusGain).not.toHaveBeenCalled();
            expect(Math.max(...mocks.projectTrackToLiveStrip.mock.invocationCallOrder)).toBeLessThan(
                mocks.wireSidechainRoutes.mock.invocationCallOrder[0] ?? 0
            );
        }

        ensureTrackStrips();
        expectReconstruction();

        vi.clearAllMocks();
        ensureTrackStrips();
        expectReconstruction();
    });

    it('wires persisted sidechain routes into the engine after strips exist', () => {
        mocks.trackStoreValue.value = {
            selectedTrackId: null,
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 't1', kind: 'audio' }),
                    devices: [],
                    sends: [],
                },
            ],
        };

        ensureTrackStrips();

        expect(mocks.wireSidechainRoutes).toHaveBeenCalledTimes(1);
    });

    it('fails closed before bus or sidechain projection when a bus id is ambiguous', () => {
        const first = createTrack({ id: 'duplicate-bus', name: 'First', kind: 'bus' });
        const second = createTrack({ id: 'duplicate-bus', name: 'Second', kind: 'bus' });
        mocks.trackStoreValue.value = { selectedTrackId: null, tracks: [first, second] };

        ensureTrackStrips();

        expect(mocks.ensureBusStrip).not.toHaveBeenCalled();
        expect(mocks.setBusGain).not.toHaveBeenCalled();
        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('reports a failed strip obligation without publishing sidechain routing', () => {
        mocks.trackStoreValue.value = {
            selectedTrackId: null,
            tracks: [createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' })],
        };
        mocks.projectTrackToLiveStrip.mockReturnValue({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: 'runtime graph revision is stale',
        });

        expect(ensureTrackStrips({ collectExternalPluginActivations: true })).toEqual({
            status: 'failed',
            reason: 'runtime graph revision is stale',
        });
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('does not allocate or replay a strip for a dormant VCA', () => {
        const dormantVca = createTrack({ id: 'vca-1', name: 'VCA', kind: 'audio' });
        Object.defineProperty(dormantVca, 'kind', { value: 'vca' });
        dormantVca.devices = [{ id: 'd1', name: 'Device', type: 'device', bypassed: false, parameterValues: {} }];
        dormantVca.sends = [{ busId: 'b1', level: 0.5, preFader: false }];
        mocks.trackStoreValue.value = { selectedTrackId: null, tracks: [dormantVca] };

        ensureTrackStrips();

        expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
    });

    it('allocates a strip for a Toaster folder but not an ordinary folder', () => {
        const ordinaryFolder = createTrack({ id: 'folder-1', name: 'Folder', kind: 'folder' });
        ordinaryFolder.soloed = true;
        const toasterFolder = createTrack({ id: 'toaster-1', name: 'Toaster', kind: 'folder' });
        toasterFolder.devices = [
            { id: 'toaster-device', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} },
        ];
        mocks.trackStoreValue.value = {
            selectedTrackId: null,
            tracks: [ordinaryFolder, toasterFolder],
        };

        ensureTrackStrips();

        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledTimes(2);
        expect(mocks.projectTrackToLiveStrip).toHaveBeenLastCalledWith({ mode: 'sends', trackId: 'toaster-1' });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledWith({
            trackId: 'toaster-1',
            deferSidechainWiring: true,
            deferSends: true,
            activateDormantExternalPlugins: true,
        });
    });

    it('delegates resolved dormant-VCA routing validation to the Arrangement projector', () => {
        const dormantVca = createTrack({ id: 'vca-1', name: 'VCA', kind: 'audio' });
        Object.defineProperty(dormantVca, 'kind', { value: 'vca' });
        mocks.trackStoreValue.value = {
            selectedTrackId: null,
            tracks: [
                {
                    ...createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' }),
                    outputId: 'vca-1',
                    sends: [{ busId: 'vca-1', level: 0.5, preFader: false }],
                },
                dormantVca,
            ],
        };

        ensureTrackStrips();

        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledWith({
            trackId: 'audio-1',
            deferSidechainWiring: true,
            deferSends: true,
            activateDormantExternalPlugins: true,
        });
    });

    it('delegates resolved malformed-target validation to the Arrangement projector', () => {
        const malformedTarget = createTrack({ id: 'malformed-1', name: 'Malformed', kind: 'audio' });
        Object.defineProperty(malformedTarget, 'kind', { value: undefined });
        mocks.trackStoreValue.value = {
            selectedTrackId: null,
            tracks: [
                {
                    ...createTrack({ id: 'audio-1', name: 'Audio', kind: 'audio' }),
                    outputId: 'malformed-1',
                    sends: [{ busId: 'malformed-1', level: 0.5, preFader: false }],
                },
                malformedTarget,
            ],
        };

        ensureTrackStrips();

        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledWith({
            trackId: 'audio-1',
            deferSidechainWiring: true,
            deferSends: true,
            activateDormantExternalPlugins: true,
        });
    });

    it.each([
        undefined,
        { acceptance: 'rejected', application: 'not-applied', reason: 'stale' },
        { acceptance: 'accepted', application: 'needs-reconcile', reason: 'repair required' },
    ])('stops facade and routing publication on an ordinary initialization failure', (outcome) => {
        mocks.trackStoreValue.value = {
            tracks: [createTrack({ id: 'bus', name: 'Bus', kind: 'bus' })],
            selectedTrackId: null,
        };
        mocks.projectTrackToLiveStrip.mockReturnValue(outcome);
        expect(ensureTrackStrips().status).toBe('failed');
        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledOnce();
        expect(mocks.ensureBusStrip).not.toHaveBeenCalled();
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });

    it('collects the original activation promise once without replaying controls in the send phase', () => {
        const activation = Promise.resolve({ status: 'active' as const });
        mocks.trackStoreValue.value = {
            tracks: [createTrack({ id: 'audio', name: 'Audio', kind: 'audio' })],
            selectedTrackId: null,
        };
        mocks.projectTrackToLiveStrip.mockImplementation(
            (input: { mode?: string; onExternalPluginActivation?: (promise: typeof activation) => void }) => {
                if (input.mode === 'sends') {
                    return { status: 'projected' };
                }
                input.onExternalPluginActivation?.(activation);
                return {
                    acceptance: 'accepted',
                    application: 'applied',
                    correlation: { appRevision: 1, projectRevision: 'project-1' },
                    runtimeRevision: 1,
                };
            }
        );
        expect(ensureTrackStrips({ collectExternalPluginActivations: true })).toEqual({
            status: 'ready',
            externalPluginActivations: [activation],
        });
        expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledTimes(2);
        expect(mocks.projectTrackToLiveStrip).toHaveBeenLastCalledWith({ mode: 'sends', trackId: 'audio' });
        expect(mocks.wireSidechainRoutes).toHaveBeenCalledOnce();
    });

    it('collects only exact scan-known hosted effects, including descriptor IDs', () => {
        const activation = Promise.resolve({ status: 'active' as const });
        const device = (id: string, reference: string) => ({
            id,
            name: id,
            type: 'external-plugin',
            bypassed: false,
            parameterValues: {},
            externalPluginId: reference,
            externalInstanceId: `instance-${id}`,
        });
        const devices = [
            { ...device('moved', 'old-path-id'), externalPluginPortableId: 'clap:moved-descriptor' },
            device('effect', 'effect-id'),
            device('descriptor', 'descriptor-id'),
            device('instrument', 'instrument-id'),
            device('unknown', 'unknown-id'),
            device('name', 'Display Name'),
        ];
        mocks.trackStoreValue.value = {
            tracks: [{ ...createTrack({ id: 'audio', name: 'Audio', kind: 'audio' }), devices }],
            selectedTrackId: null,
        };
        const scanned = (id: string, descriptor_id: string, category: string, name = id) => ({
            id,
            descriptor_id,
            category,
            name,
            vendor: '',
            format: 'clap',
            path: '',
            version: '',
            num_inputs: 2,
            num_outputs: 2,
            num_parameters: 0,
            has_custom_ui: false,
        });
        pluginScanStore.set({
            ...defaultPluginScanState,
            scannedPlugins: [
                scanned('effect-id', 'effect-descriptor', 'effect'),
                scanned('other-id', 'descriptor-id', 'reverb'),
                scanned('instrument-id', 'instrument-descriptor', 'instrument'),
                scanned('name-id', 'name-descriptor', 'effect', 'Display Name'),
                scanned('new-path-id', 'moved-descriptor', 'effect'),
            ],
        });
        mocks.projectTrackToLiveStrip.mockImplementation(
            (input: {
                mode?: string;
                onExternalPluginActivation?: (promise: typeof activation, id: string) => void;
            }) => {
                if (input.mode === 'sends') {
                    return { status: 'projected' };
                }
                for (const item of devices) {
                    input.onExternalPluginActivation?.(activation, item.externalInstanceId);
                }
                return { acceptance: 'accepted', application: 'applied', runtimeRevision: 1 };
            }
        );
        try {
            expect(ensureTrackStrips({ collectHostedEffectActivations: true })).toEqual({
                status: 'ready',
                externalPluginActivations: [],
                hostedEffectActivations: [
                    { instanceId: 'instance-moved', activation },
                    { instanceId: 'instance-effect', activation },
                    { instanceId: 'instance-descriptor', activation },
                ],
            });
        } finally {
            pluginScanStore.set(defaultPluginScanState);
        }
    });

    it('reports send owner admission failure before final sidechain wiring', () => {
        mocks.trackStoreValue.value = {
            tracks: [createTrack({ id: 'audio', name: 'Audio', kind: 'audio' })],
            selectedTrackId: null,
        };
        mocks.projectTrackToLiveStrip.mockImplementation((input: { mode?: string }) => {
            if (input.mode === 'sends') {
                return { status: 'rejected', reason: 'routing owner changed' };
            }
            return {
                acceptance: 'accepted',
                application: 'applied',
                correlation: { appRevision: 1, projectRevision: 'project-1' },
                runtimeRevision: 1,
            };
        });
        expect(ensureTrackStrips()).toEqual({ status: 'failed', reason: 'routing owner changed' });
        expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
    });
});
