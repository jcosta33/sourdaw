import { type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { initYeastRackReachability } from '#/app/initYeastRackReachability';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { configureInputMonitoringProjectAccess } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, registerProductionCommandHandlers } from '#/modules/Command/useCases';
import { readYeastRack, setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';

import { DOC_PREFIX_ROOT } from '../../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../../repositories/automergeRepository';
import { branchStore } from '../../../stores/branchStore';
import { setupProjectionBridge } from '../../projection/setupProjectionBridge';
import { registerCrdtStorageRuntime } from '../../registerCrdtStorageRuntime';
import { runCrdtPersistenceOperation } from '../../runCrdtPersistenceOperation';
import { branchSwitchTransport } from '../branchSwitchTransport';
import { forkProjectBranch } from '../forkProjectBranch';
import { switchBranch } from '../switchBranch';

vi.mock('../../compactProject', () => ({ compactProject: vi.fn(() => Promise.resolve()) }));
vi.mock('../../runCrdtPersistenceOperation', () => ({ runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()) }));
vi.mock('#/modules/Yeast/engine/yeastRuntime', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/engine/yeastRuntime')>()),
    setYeastRuntimeProjection: vi.fn(),
    applyYeastRuntimeProjection: vi.fn(async () => {}),
    getYeastRuntimeStatus: () => 'ready',
    getYeastRuntimeError: () => undefined,
}));

branchSwitchTransport.configure({
    isIdle: () => true,
    stop: () => Promise.resolve(),
    hasActiveRecording: () => false,
    stopRecording: () => Promise.resolve(),
});

type RootDocument = { yeast?: unknown };

const TRACK_ID = 'branch-prune-track';
const DEVICE_ID = 'branch-prune-yeast';
const PROCESSOR_ID = 'branch-prune-groove';

function yeastTrack(): ReturnType<typeof createTrack> {
    return {
        ...createTrack({
            id: TRACK_ID,
            initialAlternativeId: 'alt-1',
            name: 'Branch prune track',
            kind: 'midi',
            withoutDefaultDevice: true,
        }),
        devices: [{ id: DEVICE_ID, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
    };
}

function activeRoot(): Doc<RootDocument> {
    const document = automergeRepository.getDoc<RootDocument>(DOC_PREFIX_ROOT);
    if (!document) {
        throw new Error('Expected an active root document');
    }
    return document;
}

function storedRackDeviceIds(document: Doc<RootDocument>): string[] {
    const slot: unknown = document.yeast ?? null;
    if (typeof slot !== 'object' || slot === null || !('racks' in slot)) {
        return [];
    }
    if (typeof slot.racks !== 'object' || slot.racks === null) {
        return [];
    }
    return Object.keys(slot.racks);
}

describe('failed branch switch keeps the outgoing branch live Yeast racks', () => {
    let disposeReachability: () => void;
    let unsubscribeProjection: () => void;

    beforeEach(async () => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        clearHandlerRegistry();
        undoHistoryStore.set({ past: [], future: [] });
        vi.mocked(runCrdtPersistenceOperation).mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        automergeRepository.reset();
        automergeRepository.createProject('yeast branch rollback');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        resetAutomergeStorageProjections(DOC_PREFIX_ROOT);
        flushAutomergeStorageWrites();
        unsubscribeProjection = setupProjectionBridge();
        branchStore.set({
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'root',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
            ],
            activeBranchId: 'main',
        });

        trackStore.set({ tracks: [yeastTrack()], selectedTrackId: TRACK_ID, ghostClips: [] });
        registerDeviceStateCopiers();
        setArrangementEventBus({ emit: async () => {} });
        configureInputMonitoringProjectAccess({
            captureRootIdentity: () => 'branch-prune-yeast',
            hasTrack: (trackId) => trackStore.value?.tracks.some((track) => track.id === trackId) ?? false,
            readTrack: (trackId) => trackStore.value?.tracks.find((track) => track.id === trackId) ?? null,
            subscribe: (listener) => trackStore.subscribe(listener),
        });
        flushAutomergeStorageWrites();
        yeastStore.hydrate();
        setActiveYeastDevice(DEVICE_ID);
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        disposeReachability = initYeastRackReachability();
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: PROCESSOR_ID, type: 'groove', name: 'Groove' },
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        disposeReachability();
        unsubscribeProjection();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        setActiveYeastDevice(null);
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        automergeRepository.reset();
    });

    it('keeps the outgoing branch rack when a switch to a branch with a stale rack fails', async () => {
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);

        const featureBranchId = await forkProjectBranch('feature');
        await executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_ID } });
        flushAutomergeStorageWrites();
        expect(trackStore.value?.tracks).toEqual([]);
        expect(storedRackDeviceIds(activeRoot())).toContain(DEVICE_ID);

        await switchBranch('main');
        flushAutomergeStorageWrites();
        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([TRACK_ID]);
        expect(storedRackDeviceIds(activeRoot())).toContain(DEVICE_ID);

        // Keep the incoming branch's staged rack removal pending until the switch has rolled back.
        vi.stubGlobal('requestAnimationFrame', () => 1);
        vi.stubGlobal('cancelAnimationFrame', () => undefined);
        const persistence = holdNextPersistence();
        const switching = switchBranch(featureBranchId);
        const switchOutcome = expect(switching).rejects.toThrow('quota exceeded');
        await vi.waitFor(() => expect(branchStore.value?.activeBranchId).toBe(featureBranchId));
        await vi.waitFor(() => expect(trackStore.value?.tracks).toEqual([]));
        persistence.reject(new Error('quota exceeded'));
        await switchOutcome;
        flushAutomergeStorageWrites();

        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([TRACK_ID]);
        expect(storedRackDeviceIds(activeRoot())).toContain(DEVICE_ID);
        expect(readYeastRack(DEVICE_ID).processors.map((processor) => processor.id)).toEqual([PROCESSOR_ID]);
    });

    function holdNextPersistence(): { reject: (reason: Error) => void } {
        let rejectHeld: (reason: Error) => void = () => undefined;
        vi.mocked(runCrdtPersistenceOperation).mockImplementationOnce(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectHeld = reject;
                })
        );
        return { reject: (reason) => rejectHeld(reason) };
    }
});
