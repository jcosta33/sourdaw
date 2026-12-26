import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const audioRuntime = vi.hoisted(() => ({
    clearRuntimeCachedAudioBuffers: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    importCachedAudioBuffers: vi.fn<
        (...args: unknown[]) => Promise<{ persist: () => Promise<boolean>; publish: () => number } | null>
    >(() => Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })),
    prepareCachedAudioBuffersFromIdb: vi.fn<
        (...args: unknown[]) => Promise<{ cancel: () => void; publish: () => number } | null>
    >(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
}));

const uiMocks = vi.hoisted(() => ({
    pickFiles: vi.fn<() => Promise<File[] | null>>(),
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    clearRuntimeCachedAudioBuffers: audioRuntime.clearRuntimeCachedAudioBuffers,
    getAudioContext: vi.fn(() => ({})),
    importCachedAudioBuffers: audioRuntime.importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb: audioRuntime.prepareCachedAudioBuffersFromIdb,
    resetAudioGraph: vi.fn(),
    setMasterGainValue: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    settleProjectSwitchPluginTeardown: vi.fn(),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('../fileDialog', () => ({ pickFiles: uiMocks.pickFiles }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: uiMocks.notifyUser }));

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';

import { deriveDeterministicProjectId, type ProjectData } from '../../models/ProjectData';
import { projectOriginalMediaPort } from '../../ports/projectOriginalMediaPort';
import references from '../../services/__tests__/fixtures/scalaParity.json';
import { defaultProjectStoreState, projectStore, type ProjectStoreState } from '../../stores/projectStore';
import { getProjectHandlers } from '../getProjectHandlers';
import { importSclFile } from '../importSclFile';
import { buildProjectData } from '../projectPersistence/fileIO/buildProjectData';
import { replaceProjectData } from '../projectPersistence/helpers/replaceProjectData';
import { runProjectLoadTransaction } from '../projectPersistence/helpers/runProjectLoadTransaction';
import { stopActiveAutoSave } from '../projectPersistence/helpers/stopActiveAutoSave';
import { newProject } from '../projectPersistence/newProject';
import { setProjectIdentityTransitionDependencies } from '../projectPersistence/projectIdentityTransitionDependencies';
import { installMultiDatabaseIndexedDb } from '../projectPersistence/saveProject/__tests__/multiDatabaseIndexedDb';
import { initProjectDirtyTracking } from '../projectPersistence/saveProject/initProjectDirtyTracking';

const DEFAULT_TUNING: ProjectStoreState['tuning'] = structuredClone(defaultProjectStoreState.tuning);
const reference = references.parsed.find((entry) => entry.id === 'mixed')!;
const secondReference = references.parsed.find((entry) => entry.id === 'ratios-and-integer-period')!;

function readStoredTuning(): ProjectStoreState['tuning'] | undefined {
    return getCrdtDoc<{ projectMeta?: { tuning?: ProjectStoreState['tuning'] } }>('root')?.projectMeta?.tuning;
}

async function seedProjectAAndBuildSuccessor(options?: {
    sameProjectId?: boolean;
}): Promise<{ projectA: ProjectStoreState; successorData: ProjectData }> {
    expect(await newProject('Project A')).toBe(true);
    flushAutomergeStorageWrites();

    const projectA = structuredClone(projectStore.value);
    if (!projectA) {
        throw new Error('Expected active Project A');
    }
    expect(projectA.loading).toBe(false);
    expect(projectA.initialized).toBe(true);

    const built = await buildProjectData();
    if (!built) {
        throw new Error('Expected built Project A snapshot');
    }

    const successorData: ProjectData = {
        ...structuredClone(built.data),
        meta: {
            ...structuredClone(built.data.meta),
            projectId: options?.sameProjectId ? projectA.projectId : deriveDeterministicProjectId('test-project-b'),
            name: 'Test Project',
            createdAt: 2_000_000_000_000,
            updatedAt: 2_000_000_000_000,
            tuning: structuredClone(DEFAULT_TUNING),
        },
        arrangement: { tracks: [] },
        arrangements: undefined,
        activeArrangementId: undefined,
        markers: [],
        tempoMap: { changes: [] },
        audioBuffers: undefined,
    };

    return { projectA, successorData };
}

function assertSuccessorUntouched(expectedProjectId: string): void {
    expect(projectStore.value?.projectId).toBe(expectedProjectId);
    expect(projectStore.value?.name).toBe('Test Project');
    expect(projectStore.value?.loading).toBe(false);
    expect(projectStore.value?.initialized).toBe(true);
    expect(projectStore.value?.tuning).toEqual(DEFAULT_TUNING);
    expect(readStoredTuning()).toEqual(DEFAULT_TUNING);
    expect(projectStore.value?.dirty).toBe(false);
    expect(undoHistoryStore.value?.past).toHaveLength(0);
    expect(uiMocks.notifyUser).not.toHaveBeenCalled();
}

describe('importSclFile post-activation replacement fencing integration', () => {
    let stopDirtyTracking: (() => void) | undefined;

    beforeAll(() => {
        installMultiDatabaseIndexedDb();
    });

    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        Container.clear();
        fillAudioEngineToken();
        localStorage.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('scala post-activation fence bootstrap');
        registerCrdtStorageRuntime();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        clearHandlerRegistry();
        registerHandlerMap(getProjectHandlers());
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        projectOriginalMediaPort.configure({
            capture: () => Promise.resolve({ media: new Map(), unavailable: [] }),
            restore: async () => undefined,
            activate: async () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        audioRuntime.clearRuntimeCachedAudioBuffers.mockReset();
        audioRuntime.clearRuntimeCachedAudioBuffers.mockImplementation(() => Promise.resolve());
        audioRuntime.importCachedAudioBuffers.mockReset();
        audioRuntime.importCachedAudioBuffers.mockImplementation(() =>
            Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })
        );
        audioRuntime.prepareCachedAudioBuffersFromIdb.mockReset();
        audioRuntime.prepareCachedAudioBuffersFromIdb.mockImplementation(() =>
            Promise.resolve({ cancel: () => undefined, publish: () => 0 })
        );
        uiMocks.pickFiles.mockReset();
        uiMocks.notifyUser.mockReset();
        agentProjectRepairStateStore.set(null);
        stopDirtyTracking = initProjectDirtyTracking();
    });

    afterEach(() => {
        stopActiveAutoSave();
        stopDirtyTracking?.();
        stopDirtyTracking = undefined;
        clearUndoHistory();
        clearHandlerRegistry();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
        vi.restoreAllMocks();
    });

    afterAll(() => {
        vi.unstubAllGlobals();
    });

    it('fences an import admitted after transaction.activate() across a different-ID replacement and allows fresh edits on successor Project B', async () => {
        const { successorData } = await seedProjectAAndBuildSuccessor();

        const importEntered = Promise.withResolvers<void>();
        const importGate = Promise.withResolvers<{ persist: () => Promise<boolean>; publish: () => number } | null>();
        audioRuntime.importCachedAudioBuffers.mockImplementationOnce(() => {
            importEntered.resolve();
            return importGate.promise;
        });

        const pickerEntered = Promise.withResolvers<void>();
        const pickerGate = Promise.withResolvers<File[] | null>();
        uiMocks.pickFiles.mockImplementationOnce(() => {
            pickerEntered.resolve();
            return pickerGate.promise;
        });

        const replacement = replaceProjectData({
            context: 'applyImportedProjectData',
            data: successorData,
            transaction: runProjectLoadTransaction(),
        });
        await importEntered.promise;

        const staleImport = importSclFile();
        await pickerEntered.promise;

        importGate.resolve({ persist: () => Promise.resolve(true), publish: () => 0 });
        await expect(replacement).resolves.toMatchObject({ status: 'committed' });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.name).toBe('Test Project');
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(true);
        // Clear any dirty flag raised by deferred storage flushes during the
        // replacement itself so the assertions below isolate the stale import.
        projectStore.set({ ...projectStore.value!, dirty: false });

        const staleFile = new File([reference.content], 'old-gesture.scl');
        const textSpy = vi.spyOn(staleFile, 'text');
        pickerGate.resolve([staleFile]);
        await staleImport;
        flushAutomergeStorageWrites();

        expect(textSpy).not.toHaveBeenCalled();
        assertSuccessorUntouched(successorData.meta.projectId!);

        uiMocks.pickFiles.mockResolvedValueOnce([new File([secondReference.content], 'fresh-b.scl')]);
        await importSclFile();
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning.name).toBe(secondReference.name);
        expect(projectStore.value?.tuning.frequencies).toHaveLength(128);
        expect(readStoredTuning()).toEqual(projectStore.value?.tuning);
        expect(projectStore.value?.dirty).toBe(true);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(uiMocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Imported scale "Unnamed" — stored on the project; no instrument consumes project tuning yet',
            'success'
        );
    });

    it('fences an import admitted after transaction.activate() across a same-ID replacement', async () => {
        const { projectA, successorData } = await seedProjectAAndBuildSuccessor({ sameProjectId: true });

        const importEntered = Promise.withResolvers<void>();
        const importGate = Promise.withResolvers<{ persist: () => Promise<boolean>; publish: () => number } | null>();
        audioRuntime.importCachedAudioBuffers.mockImplementationOnce(() => {
            importEntered.resolve();
            return importGate.promise;
        });

        const pickerEntered = Promise.withResolvers<void>();
        const pickerGate = Promise.withResolvers<File[] | null>();
        uiMocks.pickFiles.mockImplementationOnce(() => {
            pickerEntered.resolve();
            return pickerGate.promise;
        });

        const replacement = replaceProjectData({
            context: 'applyImportedProjectData',
            data: successorData,
            transaction: runProjectLoadTransaction(),
        });
        await importEntered.promise;

        const staleImport = importSclFile();
        await pickerEntered.promise;

        importGate.resolve({ persist: () => Promise.resolve(true), publish: () => 0 });
        await expect(replacement).resolves.toMatchObject({ status: 'committed' });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.name).toBe('Test Project');
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(true);
        // Clear any dirty flag raised by deferred storage flushes during the
        // replacement itself so the assertions below isolate the stale import.
        projectStore.set({ ...projectStore.value!, dirty: false });

        const staleFile = new File([reference.content], 'old-gesture-same-id.scl');
        const textSpy = vi.spyOn(staleFile, 'text');
        pickerGate.resolve([staleFile]);
        await staleImport;
        flushAutomergeStorageWrites();

        expect(textSpy).not.toHaveBeenCalled();
        assertSuccessorUntouched(projectA.projectId!);
    });

    it('fences an import admitted during clearRuntimeCachedAudioBuffers after authority switch', async () => {
        const { successorData } = await seedProjectAAndBuildSuccessor();

        const clearEntered = Promise.withResolvers<void>();
        const clearGate = Promise.withResolvers<void>();
        audioRuntime.clearRuntimeCachedAudioBuffers.mockImplementationOnce(() => {
            clearEntered.resolve();
            return clearGate.promise;
        });

        const pickerEntered = Promise.withResolvers<void>();
        const pickerGate = Promise.withResolvers<File[] | null>();
        uiMocks.pickFiles.mockImplementationOnce(() => {
            pickerEntered.resolve();
            return pickerGate.promise;
        });

        const replacement = replaceProjectData({
            context: 'applyImportedProjectData',
            data: successorData,
            transaction: runProjectLoadTransaction(),
        });
        await clearEntered.promise;

        const staleImport = importSclFile();
        await pickerEntered.promise;

        clearGate.resolve();
        await expect(replacement).resolves.toMatchObject({ status: 'committed' });
        flushAutomergeStorageWrites();
        expect(projectStore.value?.name).toBe('Test Project');
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(true);
        projectStore.set({ ...projectStore.value!, dirty: false });

        const staleFile = new File([reference.content], 'old-gesture-during-clear.scl');
        const textSpy = vi.spyOn(staleFile, 'text');
        pickerGate.resolve([staleFile]);
        await staleImport;
        flushAutomergeStorageWrites();

        expect(textSpy).not.toHaveBeenCalled();
        assertSuccessorUntouched(successorData.meta.projectId!);
    });

    it('fences a mid-transition import when replacement aborts after activation and retains fresh post-abort edits', async () => {
        const { projectA, successorData } = await seedProjectAAndBuildSuccessor();

        const importEntered = Promise.withResolvers<void>();
        const importGate = Promise.withResolvers<{ persist: () => Promise<boolean>; publish: () => number } | null>();
        audioRuntime.importCachedAudioBuffers.mockImplementationOnce(() => {
            importEntered.resolve();
            return importGate.promise;
        });

        const pickerEntered = Promise.withResolvers<void>();
        const pickerGate = Promise.withResolvers<File[] | null>();
        uiMocks.pickFiles.mockImplementationOnce(() => {
            pickerEntered.resolve();
            return pickerGate.promise;
        });

        const replacement = replaceProjectData({
            context: 'applyImportedProjectData',
            data: successorData,
            transaction: runProjectLoadTransaction(),
        });
        await importEntered.promise;

        const midTransitionImport = importSclFile();
        await pickerEntered.promise;

        importGate.resolve(null);
        await expect(replacement).resolves.toEqual({ status: 'aborted' });
        expect(projectStore.value?.name).toBe(projectA.name);
        expect(projectStore.value?.projectId).toBe(projectA.projectId);
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(true);

        const staleFile = new File([reference.content], 'mid-transition.scl');
        const textSpy = vi.spyOn(staleFile, 'text');
        pickerGate.resolve([staleFile]);
        await midTransitionImport;
        flushAutomergeStorageWrites();

        expect(textSpy).not.toHaveBeenCalled();
        expect(projectStore.value?.tuning).toEqual(projectA.tuning);
        expect(readStoredTuning()).toEqual(projectA.tuning);
        expect(projectStore.value?.dirty).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(uiMocks.notifyUser).not.toHaveBeenCalled();

        uiMocks.pickFiles.mockResolvedValueOnce([new File([secondReference.content], 'fresh-after-abort.scl')]);
        await importSclFile();
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning.name).toBe(secondReference.name);
        expect(projectStore.value?.tuning.frequencies).toHaveLength(128);
        expect(readStoredTuning()).toEqual(projectStore.value?.tuning);
        expect(projectStore.value?.dirty).toBe(true);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(uiMocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Imported scale "Unnamed" — stored on the project; no instrument consumes project tuning yet',
            'success'
        );
    });

    it('fences a pending import when CRDT document identity changes directly without a transition or initialized flip', async () => {
        const { projectA } = await seedProjectAAndBuildSuccessor();

        const pickerEntered = Promise.withResolvers<void>();
        const pickerGate = Promise.withResolvers<File[] | null>();
        uiMocks.pickFiles.mockImplementationOnce(() => {
            pickerEntered.resolve();
            return pickerGate.promise;
        });

        const staleImport = importSclFile();
        await pickerEntered.promise;

        resetCrdtProjectAuthority('Direct CRDT switch');
        if (!projectStore.value?.initialized) {
            projectStore.set({ ...projectA, dirty: false });
        }
        flushAutomergeStorageWrites();
        expect(projectStore.value?.initialized).toBe(true);
        const priorTuning = structuredClone(projectStore.value!.tuning);

        const staleFile = new File([reference.content], 'direct-crdt-switch.scl');
        const textSpy = vi.spyOn(staleFile, 'text');
        pickerGate.resolve([staleFile]);
        await staleImport;
        flushAutomergeStorageWrites();

        expect(textSpy).not.toHaveBeenCalled();
        expect(projectStore.value?.tuning).toEqual(priorTuning);
        expect(readStoredTuning()).toEqual(priorTuning);
        expect(projectStore.value?.dirty).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(uiMocks.notifyUser).not.toHaveBeenCalled();
    });
});
