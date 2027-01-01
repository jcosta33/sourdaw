import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { configureDeviceRuntimeSink } from '#/app/configureDeviceRuntimeSink';
import { configureProjectOriginalMediaPort } from '#/app/configureProjectOriginalMediaPort';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerCommandPorts } from '#/app/registerCommandPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    hostedPluginProjectIdentity,
    restoreTrackSnapshot,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { configureDurableAudioBufferOwnership, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { leaveSessionForProjectSwitch } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandRuntimeRepairPort,
    executeAppAction,
    isAppActionCommittedError,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
    syncActionReplayMetadata,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    DOC_PREFIX_ROOT,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
} from '#/modules/CrdtDocument/useCases';
import {
    defaultPluginScanState,
    externalPluginActivationStore,
    externalPluginParameterStore,
    externalPluginTailStore,
    pluginScanStore,
    type PluginScanState,
} from '#/modules/PluginHost/stores';
import {
    clearLoadedExternalPlugins,
    hasUnresolvedExternalPluginRestoreFailure,
    type loadPlugin,
    unloadPlugin,
} from '#/modules/PluginHost/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { ensureTrackStrips, repairRuntimeGraphFromProject } from '#/modules/Transport/useCases';
import { bytesToBase64 } from '#/utils/base64';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { defaultProjectStoreState, getSettledProjectId, projectStore } from '../../../stores/projectStore';
import { getDurableProjectOwnerId } from '../../getDurableProjectOwnerId';
import { getRecentProjects, recentProjectsStorage } from '../../recentProjects/helpers';
import { loadRecentProject } from '../../recentProjects/loadRecentProject';
import { collectDurableOwnedAudioBufferIds } from '../durableOwnership/collectDurableOwnedAudioBufferIds';
import { stopActiveAutoSave } from '../helpers/stopActiveAutoSave';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';
import { resetProjectStoresForProject } from '../resetProjectStoresForProject';
import { initPluginStateDirtyTracking } from '../saveProject/initPluginStateDirtyTracking';
import { initProjectDirtyTracking } from '../saveProject/initProjectDirtyTracking';
import { saveProject } from '../saveProject/saveProject';

type ScannedPlugin = PluginScanState['scannedPlugins'][number];
type LoadedPluginInstance = Awaited<ReturnType<typeof loadPlugin>>;
type Track = NonNullable<typeof trackStore.value>['tracks'][number];
type Device = Track['devices'][number];
type RootDoc = {
    tracks?: { tracks: Track[] };
};

const bridge = vi.hoisted(() => ({
    invoke: vi.fn<SourdawDesktopBridge['invoke']>(),
    invokeBinary: vi.fn<SourdawDesktopBridge['invokeBinary']>(),
    invokeBinaryResponse: vi.fn<SourdawDesktopBridge['invokeBinaryResponse']>(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn(() => Promise.resolve(false)) }));

const TRACK_ID = 'audio-1';
const PLUGIN: ScannedPlugin = {
    id: 'fixture.compressor',
    name: 'Fixture Compressor',
    vendor: 'Fixture Audio',
    format: 'vst3',
    category: 'Effect',
    path: '/Library/Audio/Plug-Ins/VST3/FixtureCompressor.vst3',
    version: '1.0.0',
    descriptor_id: 'com.fixture.compressor',
    num_inputs: 2,
    num_outputs: 2,
    num_parameters: 0,
    has_custom_ui: false,
};

const idbFactory = new IDBFactory();

let projectTimestampCounter = 1_700_003_000_000;

function nextCreatedAt(): number {
    projectTimestampCounter += 1000;
    return projectTimestampCounter;
}

function readCommittedAndProjectedTrack(): { committed: Track; projected: Track } {
    flushAutomergeStorageWrites();

    const committedTracks = getCrdtDoc<RootDoc>(DOC_PREFIX_ROOT)?.tracks?.tracks ?? [];
    const projectedTracks = trackStore.value?.tracks ?? [];
    expect(committedTracks).toHaveLength(1);
    expect(projectedTracks).toHaveLength(1);

    const committed = committedTracks[0];
    const projected = projectedTracks[0];
    if (!committed || !projected || committed.id !== TRACK_ID || projected.id !== TRACK_ID) {
        throw new Error(`Expected single track ${TRACK_ID} in both CRDT authority and trackStore`);
    }
    return { committed, projected };
}

function readSinglePersistedPluginDevice(): { device: Device; instanceId: string } {
    const { committed, projected } = readCommittedAndProjectedTrack();
    expect(committed.devices).toHaveLength(1);
    expect(projected.devices).toEqual(committed.devices);

    const device = committed.devices[0];
    if (!device || device.type !== 'external-plugin' || !device.externalInstanceId) {
        throw new Error('Expected persisted external-plugin device with externalInstanceId');
    }
    expect(device.externalPluginId).toBe(PLUGIN.id);
    return { device, instanceId: device.externalInstanceId };
}

function expectSinglePersistedDeviceMatches(expectedDevice: Device): void {
    const { committed, projected } = readCommittedAndProjectedTrack();
    expect(committed.devices).toEqual([expectedDevice]);
    expect(projected.devices).toEqual([expectedDevice]);
}

async function dispatchLoadExternalPluginExpectingCommittedError(): Promise<unknown> {
    let caughtError: unknown;
    try {
        await executeAppAction({
            type: 'loadExternalPlugin',
            payload: { pluginId: PLUGIN.id, trackId: TRACK_ID },
        });
    } catch (error) {
        caughtError = error;
    }
    expect(isAppActionCommittedError(caughtError)).toBe(true);
    return caughtError;
}

describe('interrupted external plugin load and reopen recovery', () => {
    const runningInstances = new Map<string, { pluginId: string; state: Uint8Array }>();
    const loadAttempts: Array<{ pluginId: string; instanceId: string }> = [];
    const restoredStates: Array<{ instanceId: string; bytes: number[] }> = [];
    let loadFailureReason: string | null = null;
    let nextEnginePluginId = 100;
    let activeAudioEngine: ReturnType<typeof readAudioEngine> | undefined;
    let originalCreatePanner: PropertyDescriptor | undefined;
    let stopDirtyTracking: (() => void) | undefined;
    let stopPluginDirtyTracking: (() => void) | undefined;
    let stopHistoryMirror: (() => void) | undefined;

    function requireAudioEngine(): ReturnType<typeof readAudioEngine> {
        if (!activeAudioEngine) {
            throw new Error('Expected AudioEngine to be registered for test');
        }
        return activeAudioEngine;
    }

    function expectSingleAudioStripDevice(deviceId: string): void {
        const strip = requireAudioEngine().getTrackStrip(TRACK_ID);
        expect(strip?.deviceNodes.map((node) => node.deviceId)).toEqual([deviceId]);
    }

    function seedActiveProject(name: string): { projectId: string; createdAt: number } {
        clearLoadedExternalPlugins();
        resetCrdtProjectAuthority(name);
        resetProjectStoresForProject();
        clearUndoHistory();
        transportStore.set(defaultTransportState);
        pluginScanStore.set({ ...defaultPluginScanState, scannedPlugins: [PLUGIN] });

        const projectId = crypto.randomUUID();
        const createdAt = nextCreatedAt();
        projectStore.set({
            ...defaultProjectStoreState,
            projectId,
            name,
            createdAt,
            updatedAt: createdAt,
            initialized: true,
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
        });
        flushAutomergeStorageWrites();

        const track = createTrack({
            id: TRACK_ID,
            name: 'Audio',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        restoreTrackSnapshot({ tracks: [track], selectedTrackId: track.id });
        flushAutomergeStorageWrites();
        expect(getSettledProjectId()).toBe(projectId);

        return { projectId, createdAt };
    }

    async function simulateAppRestart(previousInstanceId: string): Promise<void> {
        stopActiveAutoSave();
        runningInstances.clear();
        await unloadPlugin();
        clearLoadedExternalPlugins();
        requireAudioEngine().resetGraph();
        resetCrdtProjectAuthority('cold-boot');
        resetProjectStoresForProject();
        clearUndoHistory();
        transportStore.set(defaultTransportState);

        const coldBootAt = nextCreatedAt();
        projectStore.set({
            ...defaultProjectStoreState,
            projectId: crypto.randomUUID(),
            name: 'Cold Boot',
            createdAt: coldBootAt,
            updatedAt: coldBootAt,
            initialized: true,
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
        });
        flushAutomergeStorageWrites();

        expect(trackStore.value?.tracks).toEqual([]);
        expect(getCrdtDoc<RootDoc>(DOC_PREFIX_ROOT)?.tracks?.tracks ?? []).toEqual([]);
        expect(externalPluginActivationStore.value?.byInstanceId).toEqual({});
        expect(externalPluginParameterStore.value?.byInstanceId).toEqual({});
        expect(externalPluginTailStore.value?.tailSamplesByInstanceId).toEqual({});
        expect(hasUnresolvedExternalPluginRestoreFailure(previousInstanceId)).toBe(false);
        expect(runningInstances.size).toBe(0);
    }

    beforeEach(() => {
        runningInstances.clear();
        loadAttempts.length = 0;
        restoredStates.length = 0;
        loadFailureReason = null;
        nextEnginePluginId = 100;

        vi.stubGlobal('sourdaw', {
            invoke: bridge.invoke,
            invokeBinary: bridge.invokeBinary,
            invokeBinaryResponse: bridge.invokeBinaryResponse,
            listen: () => () => {},
        } satisfies Pick<SourdawDesktopBridge, 'invoke' | 'invokeBinary' | 'invokeBinaryResponse' | 'listen'>);
        vi.stubGlobal('indexedDB', idbFactory);
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        localStorage.clear();
        sessionStorage.clear();
        recentProjectsStorage.clear();
        installNativePreparationWorker();

        const WorkletNode = globalThis.AudioWorkletNode;
        vi.stubGlobal(
            'AudioWorkletNode',
            class extends WorkletNode {
                constructor(...args: ConstructorParameters<typeof WorkletNode>) {
                    super(...args);
                    this.port.close = vi.fn();
                }
            }
        );

        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        fillTransportRegisteredPorts();
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerProjectLifecycle();
        registerDeviceEnginePorts();
        registerSupportingServicePorts();
        registerKernelPorts();
        registerCommandPorts();
        configureAudioEngineRuntime();
        configureDeviceRuntimeSink();
        initInputMonitoringProjectAccess();

        const engine = readAudioEngine();
        activeAudioEngine = engine;
        originalCreatePanner = Object.getOwnPropertyDescriptor(engine.context, 'createStereoPanner');
        Object.defineProperty(engine.context, 'createStereoPanner', {
            configurable: true,
            value: () => {
                const node = engine.context.createGain();
                return { connect: node.connect, disconnect: node.disconnect, pan: node.gain };
            },
        });
        engine.resetGraph();

        hostedPluginProjectIdentity.setProvider(getSettledProjectId);
        setArrangementEventBus({ emit: () => Promise.resolve() });
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            recordBatch: recordActionHistoryEntries,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        sessionUndoWitnessStampPort.setProvider(stampSessionUndoWitness);
        commandRuntimeRepairPort.setProvider(repairRuntimeGraphFromProject);
        configureProjectOriginalMediaPort();
        configureCollaborationAssetOwner({ captureOwnerId: getDurableProjectOwnerId });
        configureDurableAudioBufferOwnership(collectDurableOwnedAudioBufferIds);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSessionForProjectSwitch });
        resetActionReplayAuthority();

        stopHistoryMirror = actionHistoryStore.subscribe((state) => syncActionReplayMetadata(state?.entries ?? []));
        stopDirtyTracking = initProjectDirtyTracking();
        stopPluginDirtyTracking = initPluginStateDirtyTracking();

        vi.mocked(notifyUser).mockClear();
        bridge.invoke.mockReset();
        bridge.invokeBinary.mockReset();
        bridge.invokeBinaryResponse.mockReset();

        bridge.invoke.mockImplementation((command, args) => {
            if (command === 'load_plugin') {
                const [pluginId, instanceId] = args ?? [];
                if (typeof pluginId !== 'string' || typeof instanceId !== 'string') {
                    throw new TypeError('Expected string pluginId and instanceId for load_plugin');
                }
                loadAttempts.push({ pluginId, instanceId });
                if (loadFailureReason !== null) {
                    return Promise.reject(new Error(loadFailureReason));
                }
                if (runningInstances.has(instanceId)) {
                    return Promise.reject(
                        new Error(`Duplicate load_plugin for already-running instance ${instanceId}`)
                    );
                }
                runningInstances.set(instanceId, { pluginId, state: new Uint8Array() });
                const instance: LoadedPluginInstance = {
                    disposition: 'loaded',
                    parameter_event_generation: 1,
                    instance_id: instanceId,
                    plugin_id: pluginId,
                    name: PLUGIN.name,
                    parameters: [],
                    is_active: true,
                    latency_samples: 0,
                    latency_ms: 0,
                    tail_samples: 0,
                    tail_sequence: 0,
                    engine_plugin_id: nextEnginePluginId++,
                };
                return Promise.resolve(instance);
            }
            if (command === 'unload_plugin') {
                const [instanceId] = args ?? [];
                if (instanceId === undefined) {
                    const unloadedInstanceIds = [...runningInstances.keys()];
                    runningInstances.clear();
                    return Promise.resolve({ unloadedInstanceIds, errors: [], reports: [] });
                }
                if (typeof instanceId !== 'string') {
                    throw new TypeError(`Expected string instanceId for unload_plugin, got ${String(instanceId)}`);
                }
                runningInstances.delete(instanceId);
                return Promise.resolve({ unloadedInstanceIds: [instanceId], errors: [], reports: [] });
            }
            if (command === 'set_plugin_bypass') {
                const [instanceId, bypassed] = args ?? [];
                if (typeof instanceId !== 'string' || typeof bypassed !== 'boolean') {
                    throw new TypeError('Expected string instanceId and boolean bypassed for set_plugin_bypass');
                }
                return Promise.resolve();
            }
            throw new Error(`Unexpected desktop command: ${command}`);
        });

        bridge.invokeBinaryResponse.mockImplementation((command, args) => {
            if (command !== 'get_plugin_state_bytes') {
                throw new Error(`Unexpected binary response command: ${command}`);
            }
            const [instanceId] = args ?? [];
            if (typeof instanceId !== 'string') {
                throw new TypeError('Expected string instanceId for get_plugin_state_bytes');
            }
            return Promise.resolve(Uint8Array.from(runningInstances.get(instanceId)?.state ?? []));
        });

        bridge.invokeBinary.mockImplementation((command, meta, bytes) => {
            if (command !== 'set_plugin_state_bytes') {
                throw new Error(`Unexpected binary command: ${command}`);
            }
            const [instanceId] = meta;
            if (typeof instanceId !== 'string') {
                throw new TypeError('Expected string instanceId for set_plugin_state_bytes');
            }
            const running = runningInstances.get(instanceId);
            if (!running) {
                throw new Error(`Cannot restore state onto missing native instance ${instanceId}`);
            }
            const snapshot = Uint8Array.from(bytes);
            running.state = snapshot;
            restoredStates.push({ instanceId, bytes: Array.from(snapshot) });
            return Promise.resolve();
        });
    });

    afterEach(async () => {
        stopActiveAutoSave();
        stopDirtyTracking?.();
        stopPluginDirtyTracking?.();
        stopHistoryMirror?.();
        await settleNativePreparationWorkers();
        clearLoadedExternalPlugins();
        pluginScanStore.set(defaultPluginScanState);
        if (activeAudioEngine) {
            if (originalCreatePanner) {
                Object.defineProperty(activeAudioEngine.context, 'createStereoPanner', originalCreatePanner);
            } else {
                Reflect.deleteProperty(activeAudioEngine.context, 'createStereoPanner');
            }
            activeAudioEngine.resetGraph();
            activeAudioEngine = undefined;
        }
        clearUndoHistory();
        clearHandlerRegistry();
        recentProjectsStorage.clear();
        localStorage.clear();
        sessionStorage.clear();
        Container.clear();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('repairs a failed plugin start through the real repair port with the persisted instance id', async () => {
        seedActiveProject('Repair failed start');
        loadFailureReason = 'native attach refused';

        await dispatchLoadExternalPluginExpectingCommittedError();

        const { device: persistedDevice, instanceId } = readSinglePersistedPluginDevice();
        // The failing command runs both afterCommit and afterAmbiguousCommit (#11175).
        expect(loadAttempts).toEqual([
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
        ]);
        expect(runningInstances.size).toBe(0);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({
            status: 'error',
            message: expect.stringContaining('native attach refused'),
        });

        loadFailureReason = null;
        await commandRuntimeRepairPort.repair();

        expectSinglePersistedDeviceMatches(persistedDevice);
        expect([...runningInstances.keys()]).toEqual([instanceId]);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({ status: 'active' });
        expectSingleAudioStripDevice(persistedDevice.id);
        expect(loadAttempts).toEqual([
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
        ]);
        expect(restoredStates).toEqual([]);
    });

    it('keeps the device in the project and reports unavailable when repair still cannot start the plugin', async () => {
        seedActiveProject('Repair stays unavailable');
        loadFailureReason = 'native plugin still unavailable';

        await dispatchLoadExternalPluginExpectingCommittedError();

        const { device: persistedDevice, instanceId } = readSinglePersistedPluginDevice();
        // The failing command runs both afterCommit and afterAmbiguousCommit (#11175).
        expect(loadAttempts).toEqual([
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
        ]);

        await expect(commandRuntimeRepairPort.repair()).rejects.toThrow('native plugin still unavailable');

        expectSinglePersistedDeviceMatches(persistedDevice);
        expect(runningInstances.size).toBe(0);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({
            status: 'error',
            message: expect.stringContaining('native plugin still unavailable'),
        });
        expectSingleAudioStripDevice(persistedDevice.id);
        expect(loadAttempts).toEqual([
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
        ]);
        expect(pluginScanStore.value?.scannedPlugins).toEqual([PLUGIN]);
        expect(hasUnresolvedExternalPluginRestoreFailure(instanceId)).toBe(false);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
    });

    it('opens a project saved immediately after an interrupted load and starts the plugin with defaults', async () => {
        const { projectId: savedProjectId } = seedActiveProject('Save after interrupted start');
        loadFailureReason = 'interrupted during start';

        await dispatchLoadExternalPluginExpectingCommittedError();

        const { device: persistedDevice, instanceId } = readSinglePersistedPluginDevice();
        expect(persistedDevice.externalStateChunk).toBeUndefined();

        expect(await saveProject()).toBe(true);
        const recent = getRecentProjects().find((entry) => entry.projectId === savedProjectId);
        if (!recent) {
            throw new Error('Expected saved project to appear in recent projects');
        }

        await simulateAppRestart(instanceId);
        loadFailureReason = null;
        loadAttempts.length = 0;
        restoredStates.length = 0;

        expect(await loadRecentProject(recent.key, { requireDurable: true })).toBe('committed');
        const strips = ensureTrackStrips({ collectExternalPluginActivations: true });
        expect(strips.status).toBe('ready');
        if (strips.status !== 'ready') {
            throw new Error(`Expected track strips ready, got ${strips.reason}`);
        }
        await expect(Promise.all(strips.externalPluginActivations)).resolves.toEqual([{ status: 'active' }]);

        expectSinglePersistedDeviceMatches(persistedDevice);
        expect([...runningInstances.keys()]).toEqual([instanceId]);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({ status: 'active' });
        expectSingleAudioStripDevice(persistedDevice.id);
        expect(restoredStates).toEqual([]);
        expect(loadAttempts).toEqual([{ pluginId: PLUGIN.id, instanceId }]);
    });

    it('reopens a saved project after an app stop and restores the saved plugin state', async () => {
        const { projectId: savedProjectId } = seedActiveProject('Reopen with saved state');

        await expect(
            executeAppAction({ type: 'loadExternalPlugin', payload: { pluginId: PLUGIN.id, trackId: TRACK_ID } })
        ).resolves.toBeUndefined();

        const { device: loadedDevice, instanceId } = readSinglePersistedPluginDevice();
        const savedState = new Uint8Array([11, 204, 0, 77, 159, 42]);
        const running = runningInstances.get(instanceId);
        if (!running) {
            throw new Error(`Expected running native instance ${instanceId}`);
        }
        running.state = Uint8Array.from(savedState);

        expect(await saveProject()).toBe(true);
        const recent = getRecentProjects().find((entry) => entry.projectId === savedProjectId);
        if (!recent) {
            throw new Error('Expected saved project to appear in recent projects');
        }

        const expectedChunk = bytesToBase64(savedState);
        const expectedPersistedDevice: Device = { ...loadedDevice, externalStateChunk: expectedChunk };
        expectSinglePersistedDeviceMatches(expectedPersistedDevice);

        await simulateAppRestart(instanceId);
        loadAttempts.length = 0;
        restoredStates.length = 0;

        expect(await loadRecentProject(recent.key, { requireDurable: true })).toBe('committed');
        const strips = ensureTrackStrips({ collectExternalPluginActivations: true });
        expect(strips.status).toBe('ready');
        if (strips.status !== 'ready') {
            throw new Error(`Expected track strips ready, got ${strips.reason}`);
        }
        await expect(Promise.all(strips.externalPluginActivations)).resolves.toEqual([{ status: 'active' }]);

        expectSinglePersistedDeviceMatches(expectedPersistedDevice);
        expect([...runningInstances.keys()]).toEqual([instanceId]);
        expect(runningInstances.get(instanceId)?.state).toEqual(savedState);
        expect(restoredStates).toEqual([{ instanceId, bytes: Array.from(savedState) }]);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({ status: 'active' });
        expectSingleAudioStripDevice(loadedDevice.id);
        expect(loadAttempts).toEqual([{ pluginId: PLUGIN.id, instanceId }]);
    });

    it('repairs a failed plugin start during reopen and restores the saved plugin state', async () => {
        const { projectId: savedProjectId } = seedActiveProject('Repair failed reopen with saved state');

        await expect(
            executeAppAction({ type: 'loadExternalPlugin', payload: { pluginId: PLUGIN.id, trackId: TRACK_ID } })
        ).resolves.toBeUndefined();

        const { device: loadedDevice, instanceId } = readSinglePersistedPluginDevice();
        const savedStateRepair = new Uint8Array([7, 128, 255, 19, 64]);
        const running = runningInstances.get(instanceId);
        if (!running) {
            throw new Error(`Expected running native instance ${instanceId}`);
        }
        running.state = Uint8Array.from(savedStateRepair);

        expect(await saveProject()).toBe(true);
        const recent = getRecentProjects().find((entry) => entry.projectId === savedProjectId);
        if (!recent) {
            throw new Error('Expected saved project to appear in recent projects');
        }

        const expectedChunk = bytesToBase64(savedStateRepair);
        const expectedPersistedDevice: Device = { ...loadedDevice, externalStateChunk: expectedChunk };

        await simulateAppRestart(instanceId);
        loadAttempts.length = 0;
        restoredStates.length = 0;
        loadFailureReason = 'reopen start failed';

        expect(await loadRecentProject(recent.key, { requireDurable: true })).toBe('committed');
        const strips = ensureTrackStrips({ collectExternalPluginActivations: true });
        expect(strips.status).toBe('ready');
        if (strips.status !== 'ready') {
            throw new Error(`Expected track strips ready, got ${strips.reason}`);
        }
        await expect(Promise.all(strips.externalPluginActivations)).resolves.toEqual([
            {
                status: 'failed',
                stage: 'load',
                reason: expect.stringContaining('reopen start failed'),
            },
        ]);
        expect(runningInstances.size).toBe(0);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({
            status: 'error',
            message: expect.stringContaining('reopen start failed'),
        });
        expectSinglePersistedDeviceMatches(expectedPersistedDevice);
        expect(await saveProject()).toBe(true);
        expectSinglePersistedDeviceMatches(expectedPersistedDevice);

        loadFailureReason = null;
        await commandRuntimeRepairPort.repair();

        expectSinglePersistedDeviceMatches(expectedPersistedDevice);
        expect([...runningInstances.keys()]).toEqual([instanceId]);
        expect(runningInstances.get(instanceId)?.state).toEqual(savedStateRepair);
        expect(restoredStates).toEqual([{ instanceId, bytes: Array.from(savedStateRepair) }]);
        expect(externalPluginActivationStore.value?.byInstanceId[instanceId]).toEqual({ status: 'active' });
        expectSingleAudioStripDevice(loadedDevice.id);
        expect(loadAttempts).toEqual([
            { pluginId: PLUGIN.id, instanceId },
            { pluginId: PLUGIN.id, instanceId },
        ]);
    });
});
