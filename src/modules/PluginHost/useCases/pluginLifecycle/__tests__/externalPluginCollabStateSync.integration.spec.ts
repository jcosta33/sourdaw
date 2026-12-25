import { change, clone, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { initDeviceStateReconciliation } from '#/app/initDeviceStateReconciliation';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, normalizeTrack } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    getCrdtDoc,
    hasCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { exportProjectFile } from '#/modules/Project/useCases';
import { bytesToBase64 } from '#/utils/base64';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { externalPluginActivationStore } from '../../../stores/externalPluginActivationStore';
import { activateExternalPlugin } from '../activateExternalPlugin';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';

const mocks = vi.hoisted(() => ({
    loadPluginRepo: vi.fn<(pluginId: string, instanceId: string, sampleRate: number) => Promise<unknown>>(),
    setPluginStateRepo: vi.fn<(instanceId: string, state: Uint8Array) => Promise<void>>(),
    getPluginStateRepo: vi.fn<(instanceId: string) => Promise<Uint8Array>>(),
    unloadPluginRepo: vi.fn<() => Promise<{ unloadedInstanceIds: string[]; errors: string[]; reports: never[] }>>(),
}));

vi.mock('../../../repositories/pluginBridge/loadPlugin', () => ({ loadPlugin: mocks.loadPluginRepo }));
vi.mock('../../../repositories/pluginBridge/setPluginState', () => ({ setPluginState: mocks.setPluginStateRepo }));
vi.mock('../../../repositories/pluginBridge/getPluginState', () => ({ getPluginState: mocks.getPluginStateRepo }));
vi.mock('../../../repositories/pluginBridge/unloadPlugin', () => ({ unloadPlugin: mocks.unloadPluginRepo }));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    exportCachedAudioBuffers: vi.fn(() => Promise.resolve({})),
}));
vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    getAllSidechainRoutes: vi.fn(() => []),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const TRACK_ID = 'track-9160';
const DEVICE_ID = 'dev-9160';
const INSTANCE_ID = 'inst-9160';
const PLUGIN_ID = 'serum';
const PEER_ACTOR_ID = 'bbbbbbbbbbbbbbbb';

const bytesOf = (value: string): Uint8Array => new TextEncoder().encode(value);
const S0 = bytesToBase64(bytesOf('initial-shared-state'));
const S1 = bytesToBase64(bytesOf('collaborator-state-s1'));
const S_B = bytesToBase64(bytesOf('peer-b-local-edit'));

type RootDoc = {
    tracks?: {
        tracks: Array<{
            id: string;
            devices: Array<{
                id: string;
                externalStateChunk?: string;
            }>;
        }>;
    };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function storedChunk(): string | undefined {
    return trackStore.value?.tracks[0]?.devices[0]?.externalStateChunk;
}

function warningCalls() {
    return vi.mocked(notifyUser).mock.calls.filter(([, level]) => level === 'warning');
}

function slotEntry() {
    return externalPluginActivationStore.value?.byInstanceId[INSTANCE_ID];
}

function receiveRemoteChunk(stateChunk: string): void {
    const local = getCrdtDoc<RootDoc>('root');
    if (!local) {
        throw new Error('Expected live root doc');
    }
    const remote = change(clone(local, PEER_ACTOR_ID), (draft) => {
        const device = draft.tracks?.tracks[0]?.devices[0];
        if (!device) {
            throw new Error('Expected seeded external plugin device in root CRDT document');
        }
        device.externalStateChunk = stateChunk;
    });
    replaceCrdtDocInLineage({ id: 'root', doc: merge(clone(local), remote) });
}

function seedProject(stateChunk: string): void {
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        createdAt: 1_700_000_000_000,
        dirty: false,
        loading: false,
        name: 'Collab Plugin State',
        projectId: 'cccccccc-cccc-8ccc-8ccc-cccccccccccc',
        updatedAt: 1_700_000_000_000,
    });
    trackStore.set({
        tracks: [
            normalizeTrack({
                id: TRACK_ID,
                name: 'Synth',
                kind: 'audio',
                devices: [
                    {
                        id: DEVICE_ID,
                        name: 'Serum',
                        type: 'external-plugin',
                        bypassed: false,
                        parameterValues: {},
                        externalPluginId: PLUGIN_ID,
                        externalInstanceId: INSTANCE_ID,
                        externalStateChunk: stateChunk,
                    },
                ],
            }),
        ],
        selectedTrackId: TRACK_ID,
    });
    flushAutomergeStorageWrites();
}

registerSupportingServicePorts();

describe('external plugin collaborative state sync (#9160)', () => {
    let hostState: Uint8Array;
    let stopReconciliation: (() => void) | undefined;
    let stopProjection: (() => void) | undefined;

    beforeEach(() => {
        installNativePreparationWorker();
        fillCommandRegisteredPorts();
        vi.clearAllMocks();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('external plugin collab sync');
        if (hasCrdtDoc('root')) {
            removeCrdtDoc('root');
        }
        createCrdtDoc('root');
        registerProjectSlotProjections();
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        clearLoadedExternalPlugins();

        hostState = bytesOf('defaults');
        mocks.loadPluginRepo.mockResolvedValue({
            instance_id: INSTANCE_ID,
            plugin_id: PLUGIN_ID,
            name: 'Serum',
            parameters: [],
            is_active: true,
            latency_samples: 0,
            latency_ms: 0,
            tail_samples: 0,
            tail_sequence: 0,
            engine_plugin_id: 1000,
        });
        mocks.setPluginStateRepo.mockImplementation((_id, bytes) => {
            hostState = bytes;
            return Promise.resolve();
        });
        mocks.getPluginStateRepo.mockImplementation(() => Promise.resolve(hostState));
        mocks.unloadPluginRepo.mockResolvedValue({ unloadedInstanceIds: [], errors: [], reports: [] });

        agentProjectInspectionPort.setProvider(() => ({
            audioGraphValid: true,
            projectInvariantsValid: true,
            targetFingerprints: {},
        }));

        stopReconciliation = initDeviceStateReconciliation();
        stopProjection = setupProjectionBridge();
    });

    afterEach(async () => {
        stopReconciliation?.();
        stopProjection?.();
        await settleNativePreparationWorkers();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        clearLoadedExternalPlugins();
        trackStore.set({ tracks: [], selectedTrackId: null });
        if (hasCrdtDoc('root')) {
            removeCrdtDoc('root');
        }
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('never overwrites a collaborator state with untouched S0 even before Peer B saves', async () => {
        seedProject(S0);
        await expect(
            activateExternalPlugin({
                pluginId: PLUGIN_ID,
                pluginName: 'Serum',
                instanceId: INSTANCE_ID,
                stateChunk: S0,
            })
        ).resolves.toEqual({ status: 'active' });

        // Collaborator saves S1 directly onto Peer B's view before reconciliation runs.
        const current = trackStore.value?.tracks[0]?.devices[0];
        if (!current) {
            throw new Error('Expected device');
        }
        trackStore.set({
            tracks: [
                {
                    ...trackStore.value!.tracks[0]!,
                    devices: [{ ...current, externalStateChunk: S1 }],
                },
            ],
            selectedTrackId: TRACK_ID,
        });

        await exportProjectFile();
        expect(storedChunk()).toBe(S1);
        expect(warningCalls()).toHaveLength(0);
    });

    it('applies collaborator S1 on untouched Peer B via document-origin CRDT sync', async () => {
        seedProject(S0);
        await expect(
            activateExternalPlugin({
                pluginId: PLUGIN_ID,
                pluginName: 'Serum',
                instanceId: INSTANCE_ID,
                stateChunk: S0,
            })
        ).resolves.toEqual({ status: 'active' });
        mocks.setPluginStateRepo.mockClear();

        receiveRemoteChunk(S1);
        await vi.waitFor(() => {
            expect(storedChunk()).toBe(S1);
            expect(mocks.setPluginStateRepo).toHaveBeenCalledTimes(1);
            expect(bytesToBase64(hostState)).toBe(S1);
        });

        // Subsequent capture sees S1 matching the accepted baseline and writes nothing over it.
        await exportProjectFile();
        expect(storedChunk()).toBe(S1);
        expect(warningCalls()).toHaveLength(0);
    });

    it('preserves local edits on conflict, shows a slot notice once, and clears it when Peer B saves', async () => {
        seedProject(S0);
        await expect(
            activateExternalPlugin({
                pluginId: PLUGIN_ID,
                pluginName: 'Serum',
                instanceId: INSTANCE_ID,
                stateChunk: S0,
            })
        ).resolves.toEqual({ status: 'active' });
        mocks.setPluginStateRepo.mockClear();

        // Peer B edits the plugin locally to S_B without saving yet.
        hostState = bytesOf('peer-b-local-edit');

        receiveRemoteChunk(S1);
        await vi.waitFor(() => {
            expect(slotEntry()).toEqual({
                status: 'active',
                message: expect.stringContaining('local edits'),
            });
            expect(warningCalls()).toHaveLength(1);
        });

        expect(bytesToBase64(hostState)).toBe(S_B);
        expect(mocks.setPluginStateRepo).not.toHaveBeenCalled();

        // Receiving the same conflicted chunk again does not repeat the warning.
        receiveRemoteChunk(S1);
        await Promise.resolve();
        await Promise.resolve();
        expect(warningCalls()).toHaveLength(1);
        expect(slotEntry()).toEqual({
            status: 'active',
            message: expect.stringContaining('local edits'),
        });

        // Saving Peer B's local edits commits S_B and clears the conflict notice.
        await exportProjectFile();
        expect(storedChunk()).toBe(S_B);
        expect(slotEntry()).toEqual({ status: 'active' });
    });
});
