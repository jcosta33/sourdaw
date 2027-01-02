import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { CURRENT_PROJECT_VERSION, type ProjectData } from '../../../models/ProjectData';
import { createProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { defaultMissingMediaStoreState, missingMediaStore } from '../../../stores/missingMediaStore';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore, type ProjectStoreState } from '../../../stores/projectStore';
import { getDurableProjectOwnerId } from '../../getDurableProjectOwnerId';
import { pausedProjectDirectoryWrites } from '../helpers/pausedProjectDirectoryWrites';
import { pendingStartupFolderBinding } from '../helpers/pendingStartupFolderBinding';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { loadProject } from '../loadProject';
import { openStartupBrowserCopy } from '../openStartupBrowserCopy';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';
import { reconnectStartupProjectFolder } from '../reconnectStartupProjectFolder';
import { resetProjectIdentityTransitionDependencies } from '../resetProjectIdentityTransitionDependencies';
import { folderSaveFailureNotice } from '../saveProject/folderSaveFailureNotice';
import { saveProject } from '../saveProject/saveProject';

fillCommittedLoopSlotsPort();

const CANONICAL_PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368c';
const CREATED_AT = 1700000000000;

class FakeDirectoryHandle implements FileSystemDirectoryHandle {
    readonly kind = 'directory' as const;
    private readonly children = new Map<string, FakeDirectoryHandle>();

    constructor(
        readonly name: string,
        private readonly handlers: {
            queryPermission?: (descriptor?: FileSystemHandlePermissionDescriptor) => Promise<PermissionState>;
            requestPermission?: (descriptor?: FileSystemHandlePermissionDescriptor) => Promise<PermissionState>;
            getDirectoryHandle?: (
                name: string,
                options?: FileSystemGetDirectoryOptions
            ) => Promise<FileSystemDirectoryHandle>;
        } = {}
    ) {}

    async getDirectoryHandle(
        name: string,
        options?: FileSystemGetDirectoryOptions
    ): Promise<FileSystemDirectoryHandle> {
        if (this.handlers.getDirectoryHandle) {
            return this.handlers.getDirectoryHandle(name, options);
        }
        const existing = this.children.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        const child = new FakeDirectoryHandle(name);
        this.children.set(name, child);
        return child;
    }

    getFileHandle(): Promise<FileSystemFileHandle> {
        return Promise.reject(new DOMException('Missing file', 'NotFoundError'));
    }

    isSameEntry(other: FileSystemHandle): Promise<boolean> {
        return Promise.resolve(other === this);
    }

    queryPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState> {
        if (this.handlers.queryPermission) {
            return this.handlers.queryPermission(descriptor);
        }
        return Promise.resolve('granted');
    }

    requestPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState> {
        if (this.handlers.requestPermission) {
            return this.handlers.requestPermission(descriptor);
        }
        return this.queryPermission(descriptor);
    }

    async *entries(): AsyncGenerator<[string, FileSystemDirectoryHandle], undefined, unknown> {
        yield* this.children;
        return undefined;
    }

    [Symbol.asyncIterator]() {
        return this.entries();
    }

    async *keys(): AsyncGenerator<string, undefined, unknown> {
        yield* this.children.keys();
        return undefined;
    }

    async *values(): AsyncGenerator<FileSystemDirectoryHandle, undefined, unknown> {
        yield* this.children.values();
        return undefined;
    }

    async resolve(other: FileSystemHandle): Promise<string[] | null> {
        if (other === this) {
            return [];
        }
        for (const [name, child] of this.children) {
            const path = await child.resolve(other);
            if (path) {
                return [name, ...path];
            }
        }
        return null;
    }

    async removeEntry(name: string, options?: FileSystemRemoveOptions): Promise<void> {
        const child = this.children.get(name);
        if (!child) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        if (!options?.recursive && child.children.size > 0) {
            throw new DOMException('Directory is not empty', 'InvalidModificationError');
        }
        this.children.delete(name);
    }
}

type PrepareProjectDirectoryRead = typeof import('../projectDirectoryRead').prepareProjectDirectoryRead;

const mocks = vi.hoisted(() => ({
    projectStoreValue: { value: null as ProjectStoreState | null },
    projectStoreSet: vi.fn<(next: ProjectStoreState) => void>(),
    trackStoreValue: { value: null as { selectedTrackId: string | null; tracks: unknown[] } | null },
    getCrdtDoc: vi.fn((): { chordTrack?: unknown; tracks: { tracks: unknown[] }; loopStation?: unknown } => ({
        tracks: { tracks: [] },
    })),
    loadCrdtProject: vi.fn(() => Promise.resolve(true)),
    persistCrdtProject: vi.fn(() => Promise.resolve()),
    projectCrdtToStores: vi.fn(),
    startCrdtAutoSave: vi.fn(() => vi.fn()),
    compactProject: vi.fn(() => Promise.resolve()),
    captureDurableDocumentWitness: vi.fn(() => 'document-witness'),
    captureProjectIdentity: vi.fn(() => 'document-identity'),
    captureProjectRevision: vi.fn(() => 'rev-1'),
    captureProjectRootIdentity: vi.fn(() => 'root-identity'),
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    inspectStoredProjectCopy: vi.fn<
        () => Promise<{ status: 'unavailable' } | { status: 'usable'; projectName: string }>
    >(() => Promise.resolve({ status: 'unavailable' })),
    cachedAudioBuffers: new Map<string, AudioBuffer>(),
    prepareCachedAudioBuffersFromIdb: vi.fn(),
    importCachedAudioBuffers: vi.fn(),
    clearRuntimeCachedAudioBuffers: vi.fn(() => Promise.resolve()),
    ensureCachedAudioBuffersDurable: vi.fn(() =>
        Promise.resolve({ status: 'durable' as const, isCurrent: () => true, release: vi.fn() })
    ),
    ensureAudioEngineInitialized: vi.fn(() => Promise.resolve()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready' as const })),
    resetAudioGraph: vi.fn(),
    forgetProjectLatchedPedals: vi.fn(),
    resetModuleStores: vi.fn(),
    readLegacyChordTrackMigration: vi.fn(() => null),
    reconcileSessionUndoForProject: vi.fn(),
    clearUndoHistory: vi.fn(),
    migrateActiveProjectIdentity: vi.fn(() => Promise.resolve(false)),
    restoreOriginalMedia: vi.fn(() => Promise.resolve()),
    activateOriginalMedia: vi.fn(() => Promise.resolve()),
    stopActiveAutoSave: vi.fn(),
    setAutoSaveHandle: vi.fn(),
    notifyUser: vi.fn(),
    confirmUser: vi.fn(() => Promise.resolve(false)),
    showDirectoryPicker: vi.fn<() => Promise<FileSystemDirectoryHandle>>(),
    readForReopen: vi.fn(),
    projectDirectoryWrite: vi.fn(() => Promise.resolve()),
    actualPrepareProjectDirectoryRead: null as PrepareProjectDirectoryRead | null,
    prepareProjectDirectoryRead: vi.fn(),
    witnessRecords: new Map<string, string>(),
    writeNamedProjectJsonByKey: vi.fn(() => Promise.resolve()),
    readNamedProjectJson: vi.fn(() => Promise.resolve(null)),
    buildProjectData: vi.fn<() => Promise<ProjectData>>(),
    exportProjectFile: vi.fn(() => Promise.resolve('written' as const)),
}));

vi.mock('../../../stores/projectStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/projectStore')>()),
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        set: (next: ProjectStoreState) => {
            mocks.projectStoreValue.value = next;
            mocks.projectStoreSet(next);
        },
    },
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
    },
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    migrateTrimmedClipPassTakes: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: vi.fn(() => ({})),
    getCachedAudioBuffer: vi.fn(({ bufferId }: { bufferId: string }) => mocks.cachedAudioBuffers.get(bufferId) ?? null),
    prepareCachedAudioBuffersFromIdb: mocks.prepareCachedAudioBuffersFromIdb,
    importCachedAudioBuffers: mocks.importCachedAudioBuffers,
    clearRuntimeCachedAudioBuffers: mocks.clearRuntimeCachedAudioBuffers,
    ensureCachedAudioBuffersDurable: mocks.ensureCachedAudioBuffersDurable,
    resetAudioGraph: mocks.resetAudioGraph,
    forgetProjectLatchedPedals: mocks.forgetProjectLatchedPedals,
    ensureAudioEngineInitialized: mocks.ensureAudioEngineInitialized,
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: mocks.getCrdtDoc,
    loadCrdtProject: mocks.loadCrdtProject,
    persistCrdtProject: mocks.persistCrdtProject,
    projectCrdtToStores: mocks.projectCrdtToStores,
    startCrdtAutoSave: mocks.startCrdtAutoSave,
    compactProject: mocks.compactProject,
    captureDurableDocumentWitness: mocks.captureDurableDocumentWitness,
    captureProjectIdentity: mocks.captureProjectIdentity,
    captureProjectRevision: mocks.captureProjectRevision,
    captureProjectRootIdentity: mocks.captureProjectRootIdentity,
    durableDocumentMatchesLiveIgnoringSaveWrites: mocks.durableDocumentMatchesLiveIgnoringSaveWrites,
    inspectStoredProjectCopy: mocks.inspectStoredProjectCopy,
    exportSdawFile: vi.fn(() => new Blob([new Uint8Array([1, 2, 3])])),
}));

vi.mock('#/modules/CrdtDocument/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/stores')>()),
    agentProjectRepairStateStore: { value: null },
    branchStore: { value: null },
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    reconcileSessionUndoForProject: mocks.reconcileSessionUndoForProject,
    clearUndoHistory: mocks.clearUndoHistory,
}));

vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    migrateAbsoluteMidiNotes: vi.fn(),
    readLegacyChordTrackMigration: mocks.readLegacyChordTrackMigration,
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    isTransportIdle: () => true,
    stopPlayback: () => Promise.resolve(),
    countSettledTakes: () => 0,
    ensureTrackStrips: mocks.ensureTrackStrips,
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPluginsBeforeProjectSwitch: () => Promise.resolve(),
    settleProjectSwitchPluginTeardown: vi.fn(),
}));

vi.mock('../helpers/migrateModuleStoresAfterProjection', () => ({ migrateModuleStoresAfterProjection: vi.fn() }));
vi.mock('../helpers/resetModuleStoresToDefault', () => ({ resetModuleStoresToDefault: mocks.resetModuleStores }));
vi.mock('../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: mocks.stopActiveAutoSave }));
vi.mock('../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: mocks.setAutoSaveHandle }));
vi.mock('../migrateActiveProjectIdentity', () => ({
    migrateActiveProjectIdentity: mocks.migrateActiveProjectIdentity,
}));
vi.mock('../../../ports/projectOriginalMediaPort', () => ({
    projectOriginalMediaPort: {
        restore: mocks.restoreOriginalMedia,
        activate: mocks.activateOriginalMedia,
        capture: vi.fn(() => Promise.resolve({ media: new Map(), unavailable: [] })),
    },
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

vi.mock('../../../repositories/project/projectDirectory', () => ({
    projectDirectory: {
        readForReopen: mocks.readForReopen,
        write: mocks.projectDirectoryWrite,
    },
}));

vi.mock('../projectDirectoryRead', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../projectDirectoryRead')>();
    mocks.actualPrepareProjectDirectoryRead = actual.prepareProjectDirectoryRead;
    return {
        ...actual,
        prepareProjectDirectoryRead: mocks.prepareProjectDirectoryRead,
    };
});

vi.mock('../../../repositories/project/lastSavedProjectWitnessStore', () => ({
    lastSavedProjectWitnessStore: {
        read: vi.fn(async (projectId: string) => mocks.witnessRecords.get(projectId) ?? null),
        write: vi.fn(async (projectId: string, witness: string) => {
            mocks.witnessRecords.set(projectId, witness);
        }),
        remove: vi.fn(async (projectId: string) => {
            mocks.witnessRecords.delete(projectId);
        }),
    },
}));

vi.mock('../saveProject/buildPreparedProjectSaveData', () => ({
    buildPreparedProjectSaveData: async () => {
        const data = await mocks.buildProjectData();
        return {
            built: {
                data,
                missingBufferCount: 0,
                requiredAudioBufferIds: [],
                snapshotRevision: 'rev-1',
            },
            settledTakesAtSnapshot: 0,
        };
    },
}));

vi.mock('../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
}));

vi.mock('../helpers/clearStaleJoinIdentity', () => ({
    staleJoinIdentityCleanup: {
        retry: vi.fn(() => Promise.resolve(true)),
    },
}));

vi.mock('../../../repositories/project/writeNamedProjectJsonByKey', () => ({
    writeNamedProjectJsonByKey: mocks.writeNamedProjectJsonByKey,
}));

vi.mock('../../../repositories/project/readNamedProjectJson', () => ({
    readNamedProjectJson: mocks.readNamedProjectJson,
}));

vi.mock('../fileIO/exportProjectFile', () => ({ exportProjectFile: mocks.exportProjectFile }));

function makeBootProjectStore(overrides: Partial<ProjectStoreState> = {}): ProjectStoreState {
    return {
        ...defaultProjectStoreState,
        projectId: CANONICAL_PROJECT_ID,
        name: 'Boot Blank',
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        dirty: false,
        loading: true,
        identityMigrationPending: false,
        identityPersistencePending: false,
        initialized: false,
        ...overrides,
    };
}

function makeSavedProjectData(): ProjectData {
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            projectId: CANONICAL_PROJECT_ID,
            name: 'Browser Song',
            createdAt: CREATED_AT,
            updatedAt: CREATED_AT,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 4,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.8,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 4,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 0,
            masterGain: 1,
        },
        arrangement: { tracks: [] },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

function makeDirectoryRead(overrides: Partial<PreparedProjectDirectoryRead> = {}): PreparedProjectDirectoryRead {
    return {
        projectId: CANONICAL_PROJECT_ID,
        projectName: 'Folder Song',
        createdAt: CREATED_AT,
        decodedAudioBuffers: {},
        decodedDurabilitySources: {},
        frozenAudioBuffers: {},
        media: new Map(),
        commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
            input?.onAuthorityReplaced?.();
            return Promise.resolve({
                status: 'replaced' as const,
                finalize: () => Promise.resolve('finalized' as const),
            });
        }),
        ...overrides,
    };
}

describe('loadProject startup folder access recovery', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        pausedProjectDirectoryWrites.clear();
        pendingStartupFolderBinding.clear();
        folderSaveFailureNotice.clear();
        missingMediaStore.set(defaultMissingMediaStoreState);
        projectLoadFailureStore.set(null);
        mocks.cachedAudioBuffers.clear();
        mocks.witnessRecords.clear();
        mocks.trackStoreValue.value = null;

        vi.stubGlobal('indexedDB', new IDBFactory());
        const clone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown): unknown => {
            if (value instanceof FakeDirectoryHandle) {
                return value;
            }
            if (
                typeof value === 'object' &&
                value !== null &&
                'root' in value &&
                value.root instanceof FakeDirectoryHandle
            ) {
                return { ...value, root: value.root };
            }
            return clone(value);
        });

        const lockManager = createControlledLockManager();
        vi.stubGlobal('navigator', { ...navigator, locks: lockManager.locks });
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: mocks.showDirectoryPicker,
        });

        if (mocks.actualPrepareProjectDirectoryRead) {
            mocks.prepareProjectDirectoryRead.mockImplementation(mocks.actualPrepareProjectDirectoryRead);
        }

        mocks.projectStoreValue.value = makeBootProjectStore();
        mocks.getCrdtDoc.mockReturnValue({ tracks: { tracks: [] } });
        mocks.loadCrdtProject.mockResolvedValue(true);
        mocks.prepareCachedAudioBuffersFromIdb.mockImplementation(async () => ({ publish: () => 0, cancel: vi.fn() }));
        mocks.importCachedAudioBuffers.mockImplementation(async () => ({
            publish: () => 0,
            persist: () => Promise.resolve(true),
        }));
        mocks.buildProjectData.mockResolvedValue(makeSavedProjectData());
        mocks.inspectStoredProjectCopy.mockResolvedValue({ status: 'unavailable' });
        mocks.projectCrdtToStores.mockImplementation(() => {
            const current = mocks.projectStoreValue.value;
            mocks.projectStoreValue.value = makeBootProjectStore({
                name: 'Browser Song',
                dirty: current?.dirty ?? false,
                loading: current?.loading ?? false,
                initialized: current?.initialized ?? false,
            });
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
    });

    afterEach(() => {
        pausedProjectDirectoryWrites.clear();
        pendingStartupFolderBinding.clear();
        folderSaveFailureNotice.clear();
        Reflect.deleteProperty(window, 'showDirectoryPicker');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        resetProjectIdentityTransitionDependencies();
    });

    it('reports permission-needed with real browser projectName without overwriting browser copy', async () => {
        const rootHandle = new FakeDirectoryHandle('Song Folder', {
            queryPermission: async () => 'prompt',
            requestPermission: async () => 'denied',
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            rootHandle,
            'sourdaw:project:1700000000000'
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);

        expect(mocks.loadCrdtProject).not.toHaveBeenCalled();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.compactProject).not.toHaveBeenCalled();
        expect(projectLoadFailureStore.value).toEqual({
            message:
                'This browser needs permission to access project folder “Song Folder”. Reconnect the folder to reopen it, or open the copy kept in this browser — nothing will be written to the folder until it is reconnected.',
            projectName: 'Browser Song',
            projectId: CANONICAL_PROJECT_ID,
            startupFolder: {
                reason: 'permission-needed',
                folderName: 'Song Folder',
                hasUsableBrowserCopy: true,
            },
        });
    });

    it('distinguishes folder-missing (NotFoundError) from folder-damaged (missing manifest) and marks hasUsableBrowserCopy false when unavailable', async () => {
        const missingRoot = new FakeDirectoryHandle('Missing Drive', {
            queryPermission: async () => 'granted',
            getDirectoryHandle: async () => {
                throw new DOMException('Directory not found', 'NotFoundError');
            },
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            missingRoot,
            'sourdaw:project:1700000000000'
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'unavailable' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);

        expect(projectLoadFailureStore.value).toMatchObject({
            projectId: CANONICAL_PROJECT_ID,
            startupFolder: {
                reason: 'folder-missing',
                folderName: 'Missing Drive',
                hasUsableBrowserCopy: false,
            },
        });
        expect(projectLoadFailureStore.value?.message).toContain('Missing Drive');

        const existingProjectFolder = new FakeDirectoryHandle(CANONICAL_PROJECT_ID);
        const existingProjectsDir = new FakeDirectoryHandle('projects', {
            getDirectoryHandle: async () => existingProjectFolder,
        });
        const damagedRoot = new FakeDirectoryHandle('Damaged Folder', {
            queryPermission: async () => 'granted',
            getDirectoryHandle: async () => existingProjectsDir,
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            damagedRoot,
            'sourdaw:project:1700000000000'
        );
        mocks.readForReopen.mockRejectedValueOnce(
            new Error('No valid project manifest generation is available', {
                cause: new DOMException('Missing manifest.json', 'NotFoundError'),
            })
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'unavailable' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);

        expect(projectLoadFailureStore.value).toMatchObject({
            projectId: CANONICAL_PROJECT_ID,
            startupFolder: {
                reason: 'folder-damaged',
                folderName: 'Damaged Folder',
                hasUsableBrowserCopy: false,
            },
        });

        // When a usable browser copy exists, both messages state the folder cannot be reached/read and nothing is written to it.
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            missingRoot,
            'sourdaw:project:1700000000000'
        );
        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);
        expect(projectLoadFailureStore.value?.message).toMatch(/could not be found or reached/i);
        expect(projectLoadFailureStore.value?.message).toMatch(/nothing will be written to the folder/i);

        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            damagedRoot,
            'sourdaw:project:1700000000000'
        );
        mocks.readForReopen.mockRejectedValueOnce(new Error('No valid project manifest generation is available'));
        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);
        expect(projectLoadFailureStore.value?.message).toMatch(/could not be read/i);
        expect(projectLoadFailureStore.value?.message).toMatch(/nothing is written to the folder/i);
    });

    it('rethrows NewerProjectVersionError from resolveBootDirectory without setting projectLoadFailureStore', async () => {
        const rootHandle = new FakeDirectoryHandle('Newer Folder');
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            rootHandle,
            'sourdaw:project:1700000000000'
        );
        mocks.prepareProjectDirectoryRead.mockRejectedValueOnce(
            createProjectVersionTooNewError('Project version 999 requires a newer version of Sourdaw')
        );

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).rejects.toThrow(
            'Project version 999 requires a newer version of Sourdaw'
        );
        expect(projectLoadFailureStore.value).toBeNull();
    });

    it('reconnectStartupProjectFolder requests readwrite permission, leaves failure intact on decline, runs #9060 comparison on grant, and clears failure only after open', async () => {
        const requestPermission = vi.fn<
            (descriptor?: FileSystemHandlePermissionDescriptor) => Promise<PermissionState>
        >(async () => 'denied');
        const rootHandle = new FakeDirectoryHandle('Song Folder', {
            queryPermission: async () => 'prompt',
            requestPermission,
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            rootHandle,
            'sourdaw:project:1700000000000'
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);
        const failureSnapshot = projectLoadFailureStore.value;
        expect(failureSnapshot?.startupFolder?.reason).toBe('permission-needed');

        requestPermission.mockClear();
        requestPermission.mockResolvedValueOnce('denied');

        await expect(reconnectStartupProjectFolder()).resolves.toEqual({
            status: 'permission-denied',
            message:
                'Folder access was not granted. Click Reconnect folder to try again, or open the copy kept in this browser.',
        });
        expect(requestPermission).toHaveBeenCalledWith({ mode: 'readwrite' });
        expect(projectLoadFailureStore.value).toEqual(failureSnapshot);

        requestPermission.mockResolvedValueOnce('granted');
        const compareWithStored = vi.fn(async () => ({ status: 'external-ahead' as const }));
        const directory = makeDirectoryRead({ compareWithStored });
        mocks.prepareProjectDirectoryRead.mockResolvedValueOnce(directory);

        let failureDuringHydration: unknown = null;
        mocks.projectCrdtToStores.mockImplementationOnce(() => {
            const current = mocks.projectStoreValue.value;
            failureDuringHydration = projectLoadFailureStore.value;
            mocks.projectStoreValue.value = makeBootProjectStore({
                name: 'Folder Song',
                dirty: current?.dirty ?? false,
                loading: current?.loading ?? false,
                initialized: current?.initialized ?? false,
            });
        });

        await expect(reconnectStartupProjectFolder()).resolves.toEqual({ status: 'opened' });

        expect(requestPermission).toHaveBeenLastCalledWith({ mode: 'readwrite' });
        expect(mocks.prepareProjectDirectoryRead).toHaveBeenLastCalledWith(
            expect.objectContaining({ projectId: CANONICAL_PROJECT_ID, root: rootHandle }),
            expect.any(Function),
            { permissionMode: 'readwrite' }
        );
        expect(compareWithStored).toHaveBeenCalledOnce();
        expect(directory.commitDocument).toHaveBeenCalledOnce();
        expect(failureDuringHydration).not.toBeNull();
        expect(projectLoadFailureStore.value).toBeNull();
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(true);
        expect(getDurableProjectOwnerId()).toBe(CANONICAL_PROJECT_ID);
    });

    it('reconnectStartupProjectFolder completes initialization and clears failure when #9060 picks stored-ahead browser copy', async () => {
        const requestPermission = vi.fn<
            (descriptor?: FileSystemHandlePermissionDescriptor) => Promise<PermissionState>
        >(async () => 'denied');
        const rootHandle = new FakeDirectoryHandle('Song Folder', {
            queryPermission: async () => 'prompt',
            requestPermission,
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            rootHandle,
            'sourdaw:project:1700000000000'
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(false);

        requestPermission.mockResolvedValueOnce('granted');
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({ status: 'stored-ahead' as const, contentDiffers: true })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValueOnce(directory);

        await expect(reconnectStartupProjectFolder()).resolves.toEqual({ status: 'opened' });

        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.initialized).toBe(true);
        expect(projectStore.value?.dirty).toBe(true);
        expect(getDurableProjectOwnerId()).toBe(CANONICAL_PROJECT_ID);
        expect(projectLoadFailureStore.value).toBeNull();
    });

    it('openStartupBrowserCopy keeps failure store non-null until load finishes, preserves durable link, pauses folder writes, surfaces missing folder-only audio, and saves in browser only', async () => {
        const rootHandle = new FakeDirectoryHandle('Song Folder', {
            queryPermission: async () => 'prompt',
            requestPermission: async () => 'denied',
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            rootHandle,
            'sourdaw:project:1700000000000'
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);
        expect(projectLoadFailureStore.value?.startupFolder?.hasUsableBrowserCopy).toBe(true);

        const idbBuffer = MockAudioBuffer.create(1, 4, 48_000);
        mocks.cachedAudioBuffers.set('buf-idb', idbBuffer);
        mocks.getCrdtDoc.mockReturnValue({
            tracks: {
                tracks: [
                    {
                        id: 't1',
                        clips: [
                            { id: 'c1', audioBufferId: 'buf-idb' },
                            { id: 'c2', audioBufferId: 'buf-folder-only' },
                        ],
                    },
                ],
            },
        });

        const failureObservations: Array<{ phase: string; present: boolean }> = [];
        mocks.prepareCachedAudioBuffersFromIdb.mockImplementationOnce(async () => {
            failureObservations.push({ phase: 'prepareAudio', present: projectLoadFailureStore.value !== null });
            return { publish: () => 1, cancel: vi.fn() };
        });
        mocks.projectCrdtToStores.mockImplementationOnce(() => {
            const current = mocks.projectStoreValue.value;
            failureObservations.push({ phase: 'hydrate', present: projectLoadFailureStore.value !== null });
            mocks.projectStoreValue.value = makeBootProjectStore({
                name: 'Browser Song',
                dirty: current?.dirty ?? false,
                loading: current?.loading ?? false,
                initialized: current?.initialized ?? false,
            });
            mocks.trackStoreValue.value = {
                selectedTrackId: null,
                tracks: [
                    {
                        id: 't1',
                        name: 'Drums',
                        activeAlternativeId: 'alt-1',
                        alternatives: [],
                        freezeState: { status: 'unfrozen' },
                        clips: [
                            { id: 'c1', name: 'Kick', trackId: 't1', type: 'audio', audioBufferId: 'buf-idb' },
                            {
                                id: 'c2',
                                name: 'Folder Stem',
                                trackId: 't1',
                                type: 'audio',
                                audioBufferId: 'buf-folder-only',
                            },
                        ],
                    },
                ],
            };
        });

        await expect(openStartupBrowserCopy()).resolves.toEqual({ status: 'opened' });

        expect(failureObservations).toEqual([
            { phase: 'prepareAudio', present: true },
            { phase: 'hydrate', present: true },
        ]);
        expect(projectLoadFailureStore.value).toBeNull();
        expect(projectStore.value?.loading).toBe(false);
        expect(pausedProjectDirectoryWrites.isPaused(CANONICAL_PROJECT_ID)).toBe(true);
        expect((await projectDirectoryBinding.loadProjectDirectoryBinding('last'))?.root).toBe(rootHandle);
        expect(await projectDirectoryBinding.loadProjectDirectoryRoot(CANONICAL_PROJECT_ID)).toBe(rootHandle);
        expect(missingMediaStore.value?.items).toEqual([
            {
                bufferId: 'buf-folder-only',
                clipId: 'c2',
                kind: 'clip',
                label: 'Folder Stem',
                trackId: 't1',
                trackName: 'Drums',
            },
        ]);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Opened the browser copy. Project folder “Song Folder” could not be reached — saves stay in this browser and nothing is written to the folder until it is reconnected.',
            'warning'
        );

        mocks.notifyUser.mockClear();
        mocks.writeNamedProjectJsonByKey.mockClear();
        mocks.showDirectoryPicker.mockClear();
        mocks.projectDirectoryWrite.mockClear();

        await expect(saveProject()).resolves.toBe(true);
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledOnce();
        expect(mocks.showDirectoryPicker).not.toHaveBeenCalled();
        expect(mocks.projectDirectoryWrite).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Saved in the browser. Updates to folder "Song Folder" are paused — nothing was written to the folder.',
            'warning',
            expect.objectContaining({ label: 'Download copy' })
        );

        // Background autosave deduplicates identical paused notices; an explicit Cmd+S notifies again without opening picker.
        await expect(saveProject()).resolves.toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);

        await expect(saveProject({ requestFolderSelection: true })).resolves.toBe(true);
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(3);
        expect(mocks.showDirectoryPicker).not.toHaveBeenCalled();
        expect(mocks.projectDirectoryWrite).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(2);

        // Selecting a new folder explicitly (forceFolderSelection: true) writes to the chosen folder and resumes folder writes.
        const replacementFolder = new FakeDirectoryHandle('New Folder');
        mocks.showDirectoryPicker.mockResolvedValueOnce(replacementFolder);
        await expect(saveProject({ requestFolderSelection: true, forceFolderSelection: true })).resolves.toBe(true);
        expect(mocks.showDirectoryPicker).toHaveBeenCalledOnce();
        expect(mocks.projectDirectoryWrite).toHaveBeenCalledOnce();
        expect(pausedProjectDirectoryWrites.isPaused(CANONICAL_PROJECT_ID)).toBe(false);

        await expect(saveProject()).resolves.toBe(true);
        expect(mocks.projectDirectoryWrite).toHaveBeenCalledTimes(2);
    });

    it('openStartupBrowserCopy leaves failure store intact and rolls back folder-write pause when loadCrdtProject returns false', async () => {
        const rootHandle = new FakeDirectoryHandle('Song Folder', {
            queryPermission: async () => 'prompt',
            requestPermission: async () => 'denied',
        });
        await projectDirectoryBinding.bindProjectDirectoryRoot(
            CANONICAL_PROJECT_ID,
            rootHandle,
            'sourdaw:project:1700000000000'
        );
        mocks.inspectStoredProjectCopy.mockResolvedValueOnce({ status: 'usable', projectName: 'Browser Song' });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(false);
        const failureSnapshot = projectLoadFailureStore.value;
        expect(failureSnapshot).not.toBeNull();

        mocks.loadCrdtProject.mockResolvedValueOnce(false);
        await expect(openStartupBrowserCopy()).resolves.toEqual({
            status: 'failed',
            message: 'Could not open the copy kept in this browser. Reload to try again.',
        });

        expect(projectLoadFailureStore.value).toEqual(failureSnapshot);
        expect(pausedProjectDirectoryWrites.isPaused(CANONICAL_PROJECT_ID)).toBe(false);
    });
});
