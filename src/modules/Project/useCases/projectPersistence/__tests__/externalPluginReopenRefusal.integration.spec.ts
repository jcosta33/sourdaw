import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { configureProjectOriginalMediaPort } from '#/app/configureProjectOriginalMediaPort';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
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
    hostedPluginProjectIdentity,
    hydrateTracksForProject,
    projectTrackToLiveStrip,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { configureDurableAudioBufferOwnership } from '#/modules/AudioEngine/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { leaveSessionForProjectSwitch } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    stampSessionUndoWitness,
    syncActionReplayMetadata,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    captureRootDocumentHeads,
    clearActionHistory,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntries,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
} from '#/modules/CrdtDocument/useCases';
import { externalPluginActivationStore } from '#/modules/PluginHost/stores';
import { clearLoadedExternalPlugins } from '#/modules/PluginHost/useCases';
import type { activateExternalPlugin } from '#/modules/PluginHost/useCases';
import { bytesToBase64 } from '#/utils/base64';

import { readNamedProjectJson } from '../../../repositories/project/readNamedProjectJson';
import { getSettledProjectId, projectStore } from '../../../stores/projectStore';
import { createFreshProjectMetadata } from '../../createFreshProjectMetadata';
import { getDurableProjectOwnerId } from '../../getDurableProjectOwnerId';
import { getRecentProjects, recentProjectsStorage } from '../../recentProjects/helpers';
import { loadRecentProject } from '../../recentProjects/loadRecentProject';
import { collectDurableOwnedAudioBufferIds } from '../durableOwnership/collectDurableOwnedAudioBufferIds';
import { resetModuleStoresToDefault } from '../helpers/resetModuleStoresToDefault';
import { stopActiveAutoSave } from '../helpers/stopActiveAutoSave';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';
import { initPluginStateDirtyTracking } from '../saveProject/initPluginStateDirtyTracking';
import { initProjectDirtyTracking } from '../saveProject/initProjectDirtyTracking';
import { saveProject } from '../saveProject/saveProject';

const bridge = vi.hoisted(() => ({
    invoke: vi.fn<(command: string, args?: { instanceId?: string; pluginId?: string }) => Promise<unknown>>(),
    binaryWrite: vi.fn<
        (input: { command: string; bytes: Uint8Array; positionalMeta?: string[] }) => Promise<void>
    >(),
}));

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    isDesktopRuntime: () => true,
    desktopInvoke: bridge.invoke,
    invokeWithBinaryBody: bridge.binaryWrite,
    desktopListen: vi.fn(() => Promise.resolve(() => undefined)),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn(() => Promise.resolve(false)) }));

const TRACK_ID = 'reopened-hosted-track';
const REFUSAL = 'fixture temporarily refused the first plugin load';
const STATE_A = new Uint8Array([0, 255, 31, 128, 7]);
const STATE_B = new Uint8Array([42, 0, 129, 254, 3, 99]);
const slots = [
    {
        id: 'hosted-device-a',
        name: 'Hosted A',
        type: 'external-plugin' as const,
        bypassed: true,
        parameterValues: {},
        externalPluginId: 'fixture.hosted-a',
        externalPluginPortableId: 'clap:fixture.hosted-a',
        externalInstanceId: 'hosted-instance-a',
        externalStateChunk: bytesToBase64(STATE_A),
    },
    {
        id: 'hosted-device-b',
        name: 'Hosted B',
        type: 'external-plugin' as const,
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'fixture.hosted-b',
        externalPluginPortableId: 'vst3:fixture.hosted-b',
        externalInstanceId: 'hosted-instance-b',
        externalStateChunk: bytesToBase64(STATE_B),
    },
];

type Root = {
    tracks?: { tracks: { id: string; devices: typeof slots }[] };
};
type Activation = ReturnType<typeof activateExternalPlugin>;

function expectSavedSlotsAndCleanHistory() {
    const root = getCrdtDoc<Root>('root');
    const authoritative = root?.tracks?.tracks.find((track) => track.id === TRACK_ID);
    const projected = trackStore.value?.tracks.find((track) => track.id === TRACK_ID);
    expect(authoritative?.devices).toEqual(slots);
    expect(projected?.devices).toEqual(slots);
    expect(projectStore.value?.dirty).toBe(false);
    expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
    expect(actionHistoryStore.value?.entries ?? []).toEqual([]);
}

function replay(deviceId: string): Activation {
    const activations: Activation[] = [];
    projectTrackToLiveStrip({
        mode: 'device-controls',
        trackId: TRACK_ID,
        deviceId,
        activateDormantExternalPlugins: true,
        onExternalPluginActivation: (activation) => activations.push(activation),
    });
    expect(activations).toHaveLength(1);
    const activation = activations[0];
    if (!activation) {
        throw new Error('Expected the real projection to start hosted activation');
    }
    return activation;
}

function replaceActiveAuthority(name: string, createdAt: number): string {
    stopActiveAutoSave();
    clearLoadedExternalPlugins();
    resetCrdtProjectAuthority(name);
    resetModuleStoresToDefault();
    clearUndoHistory();
    const metadata = createFreshProjectMetadata({ name, loading: false, initialized: true });
    projectStore.set({ ...metadata, createdAt, updatedAt: createdAt });
    flushAutomergeStorageWrites();
    if (!metadata.projectId) {
        throw new Error('Expected the new authority to have a project identity');
    }
    return metadata.projectId;
}

describe('durable hosted project reopen after one plugin load refusal', () => {
    let stopDirtyTracking: (() => void) | undefined;
    let stopPluginDirtyTracking: (() => void) | undefined;
    let stopHistoryMirror: (() => void) | undefined;
    const runtimeStates = new Map<string, Uint8Array>();

    beforeEach(() => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        localStorage.clear();
        sessionStorage.clear();
        recentProjectsStorage.clear();
        installNativePreparationWorker();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerProjectLifecycle();
        registerDeviceEnginePorts();
        registerSupportingServicePorts();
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
        stopHistoryMirror = actionHistoryStore.subscribe((state) => syncActionReplayMetadata(state?.entries ?? []));
        stopDirtyTracking = initProjectDirtyTracking();
        stopPluginDirtyTracking = initPluginStateDirtyTracking();
        configureProjectOriginalMediaPort();
        configureCollaborationAssetOwner({ captureOwnerId: getDurableProjectOwnerId });
        configureDurableAudioBufferOwnership(collectDurableOwnedAudioBufferIds);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSessionForProjectSwitch });
        resetActionReplayAuthority();
        runtimeStates.clear();
        bridge.invoke.mockReset();
        bridge.binaryWrite.mockReset();
        bridge.binaryWrite.mockImplementation(({ command, bytes, positionalMeta }) => {
            expect(command).toBe('set_plugin_state_bytes');
            const instanceId = positionalMeta?.[0];
            if (!instanceId) {
                throw new Error('Expected binary restoration to identify its native instance');
            }
            runtimeStates.set(instanceId, Uint8Array.from(bytes));
            return Promise.resolve();
        });
        let refuseA = true;
        bridge.invoke.mockImplementation((command, args) => {
            if (command === 'unload_plugin') {
                expect(args).toEqual({});
                expect(runtimeStates.size).toBe(0);
                return Promise.resolve({ unloadedInstanceIds: [], errors: [], reports: [] });
            }
            if (command !== 'load_plugin' || !args?.instanceId || !args.pluginId) {
                throw new Error(`Unexpected desktop command: ${command}`);
            }
            if (args.instanceId === 'hosted-instance-a' && refuseA) {
                refuseA = false;
                return Promise.reject(new Error(REFUSAL));
            }
            runtimeStates.set(args.instanceId, new Uint8Array([9, 9]));
            return Promise.resolve({
                disposition: 'loaded',
                instance_id: args.instanceId,
                plugin_id: args.pluginId,
                name: args.instanceId,
                parameters: [],
                is_active: true,
                latency_samples: 0,
                latency_ms: 0,
                tail_samples: 0,
                tail_sequence: 0,
                engine_plugin_id: args.instanceId === 'hosted-instance-a' ? 1001 : 1002,
            });
        });
    });

    afterEach(async () => {
        stopActiveAutoSave();
        stopDirtyTracking?.();
        stopPluginDirtyTracking?.();
        stopHistoryMirror?.();
        await settleNativePreparationWorkers();
        clearLoadedExternalPlugins();
        clearUndoHistory();
        clearHandlerRegistry();
        Container.clear();
        vi.unstubAllGlobals();
    });

    it('restores each saved slot into its own instance on a targeted retry without changing the project', async () => {
        const savedProjectId = replaceActiveAuthority('Two hosted slots', 1_700_002_000_000);
        hydrateTracksForProject({
            tracks: [{ id: TRACK_ID, name: 'Hosted track', kind: 'audio', devices: slots }],
        });
        flushAutomergeStorageWrites();
        expect(await saveProject()).toBe(true);
        const recent = getRecentProjects().find((entry) => entry.projectId === savedProjectId);
        if (!recent) {
            throw new Error('Expected Save to publish its durable Recent entry');
        }
        expect(await readNamedProjectJson(recent.key)).not.toBeNull();

        const outgoingProjectId = replaceActiveAuthority('Different outgoing project', 1_700_002_000_001);
        expect(outgoingProjectId).not.toBe(savedProjectId);
        expect(trackStore.value?.tracks.some((track) => track.id === TRACK_ID)).toBe(false);
        expect(getCrdtDoc<Root>('root')?.tracks?.tracks.some((track) => track.id === TRACK_ID) ?? false).toBe(false);
        expect(await loadRecentProject(recent.key, { requireDurable: true })).toBe('committed');
        expect(projectStore.value?.projectId).toBe(savedProjectId);
        expectSavedSlotsAndCleanHistory();
        expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('unload_plugin', {});
        const reopenedHeads = captureRootDocumentHeads();

        const refused = replay('hosted-device-a');
        const sibling = replay('hosted-device-b');
        await expect(refused).resolves.toEqual({
            status: 'failed',
            stage: 'load',
            reason: expect.stringContaining(REFUSAL),
        });
        await expect(sibling).resolves.toEqual({ status: 'active' });
        expect(externalPluginActivationStore.value?.byInstanceId['hosted-instance-a']).toEqual({
            status: 'error',
            message: expect.stringContaining(REFUSAL),
        });
        expect(externalPluginActivationStore.value?.byInstanceId['hosted-instance-b']).toEqual({ status: 'active' });
        expect(runtimeStates.has('hosted-instance-a')).toBe(false);
        expect(runtimeStates.get('hosted-instance-b')).toEqual(STATE_B);
        expect(bridge.binaryWrite).toHaveBeenCalledTimes(1);
        expectSavedSlotsAndCleanHistory();
        expect(captureRootDocumentHeads()).toEqual(reopenedHeads);

        await expect(replay('hosted-device-a')).resolves.toEqual({ status: 'active' });
        expect(externalPluginActivationStore.value?.byInstanceId['hosted-instance-a']).toEqual({ status: 'active' });
        expect(externalPluginActivationStore.value?.byInstanceId['hosted-instance-b']).toEqual({ status: 'active' });
        const loadedInstances = bridge.invoke.mock.calls
            .filter(([command]) => command === 'load_plugin')
            .map(([command, args]) => [command, args?.pluginId, args?.instanceId]);
        expect(loadedInstances).toEqual([
            ['load_plugin', 'fixture.hosted-a', 'hosted-instance-a'],
            ['load_plugin', 'fixture.hosted-b', 'hosted-instance-b'],
            ['load_plugin', 'fixture.hosted-a', 'hosted-instance-a'],
        ]);
        const restoredStates = bridge.binaryWrite.mock.calls.map(([input]) => [
            input.command,
            input.positionalMeta,
            Array.from(input.bytes),
        ]);
        expect(restoredStates).toEqual([
            ['set_plugin_state_bytes', ['hosted-instance-b'], Array.from(STATE_B)],
            ['set_plugin_state_bytes', ['hosted-instance-a'], Array.from(STATE_A)],
        ]);
        expect(runtimeStates).toEqual(
            new Map([
                ['hosted-instance-b', STATE_B],
                ['hosted-instance-a', STATE_A],
            ])
        );
        expectSavedSlotsAndCleanHistory();
        expect(captureRootDocumentHeads()).toEqual(reopenedHeads);
    });
});
