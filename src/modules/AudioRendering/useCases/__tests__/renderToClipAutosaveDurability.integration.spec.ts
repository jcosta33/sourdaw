import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => Promise<void>>(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

const CREATED_AT = 1_700_000_000_000;
const MODULE_LOAD_TIMEOUT_MS = 180_000;
const SAVE_FAILED_MESSAGE = 'Save failed — your latest changes could not be persisted.';

function createPcmBuffer(length: number, sampleRate = 48_000, seed = 0.25): AudioBuffer {
    const left = new Float32Array(length).fill(seed);
    const right = new Float32Array(length).fill(-seed);
    return {
        copyFromChannel: (destination: Float32Array, channel: number, startInChannel = 0) => {
            const source = channel === 0 ? left : right;
            destination.set(source.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source: Float32Array, channel: number) => {
            (channel === 0 ? left : right).set(source);
        },
        duration: length / sampleRate,
        getChannelData: (channel: number) => (channel === 0 ? left : right),
        length,
        numberOfChannels: 2,
        sampleRate,
    };
}

function readCommittedBufferRow(bufferId: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const openRequest = indexedDB.open('sourdaw-audio');
        openRequest.onerror = () => {
            const reason = openRequest.error;
            reject(reason instanceof Error ? reason : new Error('IndexedDB open failed'));
        };
        openRequest.onsuccess = () => {
            const database = openRequest.result;
            if (!database.objectStoreNames.contains('buffers')) {
                database.close();
                resolve(undefined);
                return;
            }
            const request = database.transaction('buffers', 'readonly').objectStore('buffers').get(bufferId);
            request.onerror = () => {
                database.close();
                const reason = request.error;
                reject(reason instanceof Error ? reason : new Error('IndexedDB read failed'));
            };
            request.onsuccess = () => {
                database.close();
                resolve(request.result);
            };
        };
    });
}

function loadModules() {
    return Promise.all([
        import('#/modules/AudioEngine/useCases'),
        import('#/modules/AudioEngine/stores'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Project/useCases'),
        import('#/modules/Project/stores'),
        import('#/modules/CrdtDocument/useCases'),
        import('#/app/registerProjectLifecycle'),
        import('#/app/registerDeviceEnginePorts'),
        import('#/app/registerSupportingServicePorts'),
        import('#/app/configureProjectOriginalMediaPort'),
        import('#/app/__tests__/fillCommandRegisteredPorts'),
        import('#/app/__tests__/fillAudioEngineToken'),
        import('#/app/__tests__/fillCrdtDocumentRegisteredPorts'),
        import('#/app/__tests__/fillTransportRegisteredPorts'),
        import('#/modules/WorkspaceShell/useCases'),
        import('../renderToClip'),
    ]);
}

describe('renderToClip autosave durability', () => {
    let modules: Awaited<ReturnType<typeof loadModules>>;
    let sharedIndexedDb: IDBFactory;
    let durabilityStatuses: string[] = [];
    let renderSequence = 0;

    beforeAll(async () => {
        sharedIndexedDb = new IDBFactory();
        modules = await loadModules();
    }, MODULE_LOAD_TIMEOUT_MS);

    beforeEach(() => {
        vi.stubGlobal('indexedDB', sharedIndexedDb);
        vi.stubGlobal('Worker', undefined);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        installNativePreparationWorker();
        clearHandlerRegistry();
        localStorage.clear();
        mocks.notifyUser.mockReset();
        mocks.notifyUser.mockResolvedValue(undefined);
        durabilityStatuses = [];
    });

    afterEach(async () => {
        await modules[0].clearRuntimeCachedAudioBuffers();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set(structuredClone(defaultTrackState));
        await settleNativePreparationWorkers();
        Container.clear();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }, 30_000);

    async function bootProject() {
        renderSequence += 1;
        const createdAt = CREATED_AT + renderSequence;
        const [
            engineUseCases,
            ,
            arrangementUseCases,
            projectUseCases,
            { projectStore },
            crdtUseCases,
            { registerProjectLifecycle },
            { registerDeviceEnginePorts },
            { registerSupportingServicePorts },
            { configureProjectOriginalMediaPort },
            { fillCommandRegisteredPorts },
            { fillAudioEngineToken },
            { fillCrdtDocumentRegisteredPorts },
            { fillTransportRegisteredPorts },
            { getWorkspaceHandlers },
            { renderToClip },
        ] = modules;

        registerDeviceEnginePorts();
        const context = engineUseCases.readAudioEngine().context as AudioContext & {
            createBuffer: (channels: number, length: number, sampleRate: number) => AudioBuffer;
        };
        context.createBuffer = (channels, length, sampleRate) => createPcmBuffer(length, sampleRate, channels * 0.1);
        arrangementUseCases.setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(arrangementUseCases.getArrangementHandlers());
        registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });

        crdtUseCases.registerCrdtStorageRuntime();
        projectUseCases.setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });
        engineUseCases.configureDurableAudioBufferOwnership(projectUseCases.collectDurableOwnedAudioBufferIds);
        crdtUseCases.resetCrdtProjectAuthority(`Durability ${renderSequence}`);
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        fillCrdtDocumentRegisteredPorts();
        fillTransportRegisteredPorts();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        configureProjectOriginalMediaPort();

        projectStore.set({
            ...modules[4].defaultProjectStoreState,
            name: 'Inline render durability',
            projectId: '11111111-2222-4333-8444-555555555555',
            createdAt,
            updatedAt: createdAt,
            dirty: true,
            loading: false,
            initialized: true,
        });

        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });

        const realEnsure = engineUseCases.ensureCachedAudioBuffersDurable;
        vi.spyOn(engineUseCases, 'ensureCachedAudioBuffersDurable').mockImplementation(async (ids, scope, options) => {
            const result = await realEnsure(ids, scope, options);
            durabilityStatuses.push(result.status);
            return result;
        });

        return {
            projectStore,
            saveProject: projectUseCases.saveProject,
            markDirty: projectUseCases.markDirty,
            renderToClip,
        };
    }

    it('makes rendered PCM durable in IndexedDB before renderToClip exposes the clip to autosave across a failed first write', async () => {
        const h = await bootProject();
        const originalTransaction = IDBDatabase.prototype.transaction;
        let abortFirstAudioWrite = true;
        vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
            this: IDBDatabase,
            ...args: Parameters<IDBDatabase['transaction']>
        ) {
            const tx = originalTransaction.apply(this, args);
            const storeNames = args[0];
            const mode = args[1];
            const scope = typeof storeNames === 'string' ? [storeNames] : storeNames;
            if (
                abortFirstAudioWrite &&
                this.name === 'sourdaw-audio' &&
                mode === 'readwrite' &&
                Array.from(scope).includes('buffers')
            ) {
                abortFirstAudioWrite = false;
                queueMicrotask(() => {
                    try {
                        tx.abort();
                    } catch (error) {
                        // A transaction that already aborted or completed throws InvalidStateError on abort.
                        if (!(error instanceof DOMException)) {
                            throw error;
                        }
                    }
                });
            }
            return tx;
        });

        const rendered = await h.renderToClip({
            targetTrackId: 'new',
            startBeat: 0,
            endBeat: 4,
            tailSeconds: 0,
            buffer: createPcmBuffer(48_000 * 2, 48_000, 0.6),
            name: 'First print',
        });

        expect(rendered).not.toBeNull();
        if (!rendered) {
            return;
        }
        h.markDirty();
        const committedBeforeSave = await readCommittedBufferRow(rendered.audioBufferId);
        const saved = await h.saveProject();

        expect(committedBeforeSave).toBeDefined();
        expect(saved).toBe(true);
        expect(h.projectStore.value?.dirty).toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(SAVE_FAILED_MESSAGE, 'error');
    }, 60_000);

    it('keeps a superseded background durability preflight quiet and lets the next snapshot retry and persist', async () => {
        const h = await bootProject();
        const first = await h.renderToClip({
            targetTrackId: 'new',
            startBeat: 0,
            endBeat: 4,
            tailSeconds: 0,
            buffer: createPcmBuffer(48_000 * 2, 48_000, 0.3),
            name: 'Baseline print',
        });
        expect(first).not.toBeNull();
        if (!first) {
            return;
        }
        h.markDirty();
        expect(await h.saveProject()).toBe(true);
        expect(h.projectStore.value?.dirty).toBe(false);

        const second = await h.renderToClip({
            targetTrackId: 'new',
            startBeat: 4,
            endBeat: 8,
            tailSeconds: 0,
            buffer: createPcmBuffer(48_000 * 2, 48_000, 0.7),
            name: 'Second print',
        });
        expect(second).not.toBeNull();
        if (!second) {
            return;
        }
        h.markDirty();

        let injected = false;
        const originalGet = IDBObjectStore.prototype.get;
        const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
            this: IDBObjectStore,
            ...args: Parameters<IDBObjectStore['get']>
        ) {
            const request = originalGet.apply(this, args);
            const query = args[0];
            if (
                !injected &&
                this.name === 'buffers' &&
                query === second.audioBufferId &&
                this.transaction.mode === 'readonly'
            ) {
                injected = true;
                queueMicrotask(() => {
                    const prior = request.onsuccess;
                    request.onsuccess = (event) => {
                        prior?.call(request, event);
                        // Another writer replaces the required buffer's source mid-barrier.
                        modules[0].cacheAudioBuffer({
                            buffer: createPcmBuffer(48_000, 48_000, 0.9),
                            bufferId: second.audioBufferId,
                        });
                    };
                });
            }
            return request;
        });

        mocks.notifyUser.mockClear();
        const supersededSave = await h.saveProject();
        const failedToastCount = mocks.notifyUser.mock.calls.filter(
            (call) => call[0] === SAVE_FAILED_MESSAGE && call[1] === 'error'
        ).length;
        const sawSuperseded = durabilityStatuses.includes('superseded');
        getSpy.mockRestore();
        const dirtyAfterSuperseded = h.projectStore.value?.dirty;

        const retrySave = await h.saveProject();

        expect(sawSuperseded).toBe(true);
        expect(supersededSave).toBe(false);
        expect(dirtyAfterSuperseded).toBe(true);
        expect(failedToastCount).toBe(0);
        expect(retrySave).toBe(true);
        expect(h.projectStore.value?.dirty).toBe(false);
    }, 60_000);
});
