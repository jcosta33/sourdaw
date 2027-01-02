import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { type ProjectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { type ProjectBackupRecord } from '../../../repositories/projectBackups/projectBackupTypes';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';
import { listProjectBackups } from '../../projectBackups/listProjectBackups';
import { pinnedProjectBackups } from '../../projectBackups/pinnedProjectBackups';
import { readProjectBackup } from '../../projectBackups/readProjectBackup';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { loadProject } from '../loadProject';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';
import { resetProjectIdentityTransitionDependencies } from '../resetProjectIdentityTransitionDependencies';

fillCommittedLoopSlotsPort();

const CANONICAL_PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368c';

const mocks = vi.hoisted(() => ({
    projectStoreValue: {
        value: {
            projectId: '405e744b-dead-843a-9395-86fdcd66368c',
            name: 'Boot Blank',
            createdAt: 1000,
            updatedAt: 1000,
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: false,
        } as ProjectStoreState,
    },
    projectStoreSet: vi.fn(),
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
    captureProjectRootIdentity: vi.fn(() => 'root-identity'),
    inspectCheckpointRootMedia: vi.fn(async () => ({ audioBufferIds: ['buf-browser'] })),
    cachedAudioBuffers: new Map<string, AudioBuffer>(),
    prepareCachedAudioBuffersFromIdb: vi.fn(),
    importCachedAudioBuffers: vi.fn(),
    clearRuntimeCachedAudioBuffers: vi.fn(() => Promise.resolve()),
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
    verifyAudioBufferReferences: vi.fn(),
    confirmUser: vi.fn<() => Promise<boolean>>(() => Promise.resolve(false)),
    notifyUser: vi.fn(),
    loadProjectDirectoryBinding: vi.fn<() => Promise<ProjectDirectoryBinding | null>>(() => Promise.resolve(null)),
    rememberProjectDirectoryRoot: vi.fn(),
    forgetProjectDirectoryRootForSession: vi.fn(),
    detachProjectDirectoryLinks: vi.fn(() =>
        Promise.resolve({ removedProjectLink: true, restore: () => Promise.resolve() })
    ),
    prepareProjectDirectoryRead: vi.fn(),
    onWriteProjectBackupRecord: null as ((record: ProjectBackupRecord) => Promise<void> | void) | null,
}));

vi.mock('../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        set: mocks.projectStoreSet,
    },
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: vi.fn(() => ({})),
    getCachedAudioBuffer: vi.fn(({ bufferId }: { bufferId: string }) => mocks.cachedAudioBuffers.get(bufferId) ?? null),
    prepareCachedAudioBuffersFromIdb: mocks.prepareCachedAudioBuffersFromIdb,
    importCachedAudioBuffers: mocks.importCachedAudioBuffers,
    clearRuntimeCachedAudioBuffers: mocks.clearRuntimeCachedAudioBuffers,
    resetAudioGraph: mocks.resetAudioGraph,
    forgetProjectLatchedPedals: mocks.forgetProjectLatchedPedals,
    ensureAudioEngineInitialized: vi.fn(() => Promise.resolve()),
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
    captureProjectRootIdentity: mocks.captureProjectRootIdentity,
    inspectCheckpointRootMedia: mocks.inspectCheckpointRootMedia,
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
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    migrateTrimmedClipPassTakes: vi.fn(),
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    isTransportIdle: () => true,
    stopPlayback: () => Promise.resolve(),
    countSettledTakes: () => 0,
    ensureTrackStrips: () => ({ status: 'ready' }),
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
vi.mock('../helpers/verifyAudioBufferReferences', () => ({
    verifyAudioBufferReferences: mocks.verifyAudioBufferReferences,
}));
vi.mock('../migrateActiveProjectIdentity', () => ({
    migrateActiveProjectIdentity: mocks.migrateActiveProjectIdentity,
}));
vi.mock('../../../ports/projectOriginalMediaPort', () => ({
    projectOriginalMediaPort: {
        restore: mocks.restoreOriginalMedia,
        activate: mocks.activateOriginalMedia,
    },
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../projectDirectoryRead', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../projectDirectoryRead')>()),
    prepareProjectDirectoryRead: mocks.prepareProjectDirectoryRead,
}));
vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        loadProjectDirectoryBinding: mocks.loadProjectDirectoryBinding,
        rememberProjectDirectoryRoot: mocks.rememberProjectDirectoryRoot,
        forgetProjectDirectoryRootForSession: mocks.forgetProjectDirectoryRootForSession,
        detachProjectDirectoryLinks: mocks.detachProjectDirectoryLinks,
    },
}));
vi.mock('../../../repositories/projectBackups/writeProjectBackupRecord', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('../../../repositories/projectBackups/writeProjectBackupRecord')>();
    return {
        writeProjectBackupRecord: async (record: ProjectBackupRecord) => {
            if (mocks.onWriteProjectBackupRecord) {
                await mocks.onWriteProjectBackupRecord(record);
            }
            return actual.writeProjectBackupRecord(record);
        },
    };
});

function makeDirectoryRead(overrides: Partial<PreparedProjectDirectoryRead> = {}): PreparedProjectDirectoryRead {
    return {
        projectId: CANONICAL_PROJECT_ID,
        projectName: 'Folder Song',
        createdAt: 1000,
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

describe('loadProject boot folder reopen reconciliation', () => {
    const createdBackupIds: string[] = [];

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('window', { showDirectoryPicker: vi.fn() });
        mocks.cachedAudioBuffers.clear();
        projectLoadFailureStore.set(null);
        mocks.projectStoreSet.mockImplementation((next: ProjectStoreState) => {
            mocks.projectStoreValue.value = next;
        });
        mocks.projectStoreValue.value = {
            projectId: CANONICAL_PROJECT_ID,
            name: 'Boot Blank',
            createdAt: 1000,
            updatedAt: 1000,
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: false,
        } as ProjectStoreState;
        mocks.getCrdtDoc.mockReturnValue({
            tracks: { tracks: [] },
        });
        mocks.prepareCachedAudioBuffersFromIdb.mockImplementation(async () => ({
            publish: () => 0,
            cancel: vi.fn(),
        }));
        mocks.importCachedAudioBuffers.mockImplementation(async () => ({
            publish: () => 0,
            persist: () => Promise.resolve(true),
        }));
        mocks.loadProjectDirectoryBinding.mockResolvedValue(null);
        mocks.onWriteProjectBackupRecord = null;
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
        });
    });

    afterEach(() => {
        while (createdBackupIds.length > 0) {
            const id = createdBackupIds.pop();
            if (id) {
                pinnedProjectBackups.release(id);
            }
        }
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        resetProjectIdentityTransitionDependencies();
    });

    it('opens the browser copy, marks dirty, keeps folder link, and resolves missing audio from folder when browser is ahead', async () => {
        const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
        mocks.loadProjectDirectoryBinding.mockResolvedValue({
            projectId: CANONICAL_PROJECT_ID,
            recentKey: 'sourdaw:project:1000',
            root: rootHandle,
        });
        const idbBuffer = MockAudioBuffer.create(1, 4, 48_000);
        const folderBuffer = MockAudioBuffer.create(1, 4, 48_000);
        const idbSource = {
            channelBytes: 16,
            numberOfChannels: 1,
            sampleRate: 48_000,
            readChannel: vi.fn(async () => undefined),
        };
        const folderSource = {
            channelBytes: 16,
            numberOfChannels: 1,
            sampleRate: 48_000,
            readChannel: vi.fn(async () => undefined),
        };
        const originalBytes = new Uint8Array([9, 8, 7]);
        const directory = makeDirectoryRead({
            decodedAudioBuffers: {
                'buf-idb': idbBuffer,
                'buf-folder': folderBuffer,
            },
            decodedDurabilitySources: {
                'buf-idb': idbSource,
                'buf-folder': folderSource,
            },
            media: new Map([['orig-hash-1', originalBytes]]),
            compareWithStored: vi.fn(async () => ({ status: 'stored-ahead' as const, contentDiffers: true })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);
        mocks.getCrdtDoc.mockReturnValue({
            tracks: {
                tracks: [
                    {
                        id: 't1',
                        clips: [
                            { id: 'c1', audioBufferId: 'buf-idb' },
                            { id: 'c2', audioBufferId: 'buf-folder' },
                        ],
                    },
                ],
            },
        });
        mocks.prepareCachedAudioBuffersFromIdb.mockImplementationOnce(async () => ({
            publish: () => {
                mocks.cachedAudioBuffers.set('buf-idb', idbBuffer);
                return 1;
            },
            cancel: vi.fn(),
        }));
        const fallbackPersist = vi.fn(() => Promise.resolve(true));
        mocks.importCachedAudioBuffers.mockImplementationOnce(async () => ({
            publish: () => {
                mocks.cachedAudioBuffers.set('buf-folder', folderBuffer);
                return 1;
            },
            persist: fallbackPersist,
        }));

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(mocks.compactProject).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
        expect(mocks.clearRuntimeCachedAudioBuffers).not.toHaveBeenCalled();
        expect(mocks.confirmUser).not.toHaveBeenCalled();
        expect(projectStore.value?.dirty).toBe(true);
        expect(projectStore.value?.loading).toBe(false);
        expect(mocks.rememberProjectDirectoryRoot).toHaveBeenCalledWith(CANONICAL_PROJECT_ID, rootHandle);
        expect(mocks.detachProjectDirectoryLinks).not.toHaveBeenCalled();
        expect(mocks.restoreOriginalMedia).toHaveBeenCalledWith(
            CANONICAL_PROJECT_ID,
            directory.media,
            expect.any(Function),
            'committed-folder'
        );
        expect(mocks.activateOriginalMedia).toHaveBeenCalledWith(
            CANONICAL_PROJECT_ID,
            ['orig-hash-1'],
            expect.any(Function)
        );
        expect(mocks.importCachedAudioBuffers).toHaveBeenCalledWith(
            expect.objectContaining({
                decodedBuffers: { 'buf-folder': folderBuffer },
                decodedDurabilitySources: { 'buf-folder': folderSource },
            })
        );
        expect(mocks.importCachedAudioBuffers.mock.calls[0]?.[0]).not.toHaveProperty('cacheIds');
        expect(fallbackPersist).toHaveBeenCalledOnce();
    });

    it('opens the browser copy cleanly when stored equals folder or differs only in metadata', async () => {
        for (const comparison of [
            { status: 'equal' as const },
            { status: 'stored-ahead' as const, contentDiffers: false },
            {
                status: 'divergent' as const,
                contentDiffers: false,
                storedRootBytes: new Uint8Array([1, 2, 3]),
                storedProjectName: 'Folder Song',
            },
        ]) {
            vi.clearAllMocks();
            mocks.projectStoreValue.value = {
                projectId: CANONICAL_PROJECT_ID,
                name: 'Boot Blank',
                createdAt: 1000,
                updatedAt: 1000,
                dirty: false,
                loading: true,
                identityMigrationPending: false,
                identityPersistencePending: false,
                initialized: false,
            } as ProjectStoreState;
            const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
            mocks.loadProjectDirectoryBinding.mockResolvedValue({
                projectId: CANONICAL_PROJECT_ID,
                recentKey: 'sourdaw:project:1000',
                root: rootHandle,
            });
            const directory = makeDirectoryRead({
                compareWithStored: vi.fn(async () => comparison),
            });
            mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);

            await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

            expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
            expect(directory.commitDocument).not.toHaveBeenCalled();
            expect(mocks.confirmUser).not.toHaveBeenCalled();
            expect(projectStore.value?.dirty).toBe(false);
            expect(mocks.rememberProjectDirectoryRoot).toHaveBeenCalledWith(CANONICAL_PROJECT_ID, rootHandle);
            expect(mocks.detachProjectDirectoryLinks).not.toHaveBeenCalled();
        }
    });

    it('opens the folder copy when folder is ahead without prompting', async () => {
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({ status: 'external-ahead' as const })),
        });

        await expect(loadProject({ directory, transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(directory.commitDocument).toHaveBeenCalledOnce();
        expect(mocks.loadCrdtProject).not.toHaveBeenCalled();
        expect(mocks.confirmUser).not.toHaveBeenCalled();
    });

    it('prompts on divergent content edits and opens browser copy while detaching folder link when user picks browser copy', async () => {
        const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
        mocks.loadProjectDirectoryBinding.mockResolvedValue({
            projectId: CANONICAL_PROJECT_ID,
            recentKey: 'sourdaw:project:1000',
            root: rootHandle,
        });
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({
                status: 'divergent' as const,
                contentDiffers: true,
                storedRootBytes: new Uint8Array([10, 20, 30]),
                storedProjectName: 'Browser Song',
            })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);
        mocks.confirmUser.mockResolvedValueOnce(false);

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(projectStore.value?.dirty).toBe(true);
        expect(mocks.detachProjectDirectoryLinks).toHaveBeenCalledWith(CANONICAL_PROJECT_ID, 'sourdaw:project:1000');
        expect(mocks.rememberProjectDirectoryRoot).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Opened the browser copy. The project folder was left untouched and unlinked so its edits are preserved.',
            'info'
        );
    });

    it('prompts on divergent content edits, backs up and pins browser copy before switching when user picks folder copy', async () => {
        const browserBytes = new Uint8Array([11, 22, 33, 44]);
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({
                status: 'divergent' as const,
                contentDiffers: true,
                storedRootBytes: browserBytes,
                storedProjectName: 'Browser Song',
            })),
        });
        const callOrder: string[] = [];
        mocks.onWriteProjectBackupRecord = (record) => {
            callOrder.push('backup-write');
            createdBackupIds.push(record.backupId);
        };
        vi.mocked(directory.commitDocument).mockImplementation(async (input) => {
            callOrder.push('commit-document');
            input?.onAuthorityReplaced?.();
            return { status: 'replaced' as const, finalize: () => Promise.resolve('finalized' as const) };
        });
        mocks.confirmUser.mockImplementationOnce(async () => {
            callOrder.push('confirm-user');
            return true;
        });

        await expect(loadProject({ directory, transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(callOrder).toEqual(['confirm-user', 'backup-write', 'commit-document']);
        const backups = await listProjectBackups(CANONICAL_PROJECT_ID);
        expect(backups).toHaveLength(1);
        const backup = backups[0]!;
        expect(backup.projectName).toBe('Browser Song');
        expect(backup.storageLocation).toBe('browser');
        expect(backup.audioBufferIds).toEqual(['buf-browser']);
        expect(pinnedProjectBackups.isPinned(backup.backupId)).toBe(true);
        const verified = await readProjectBackup(backup.backupId);
        expect(verified?.rootBytes).toEqual(browserBytes);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Opened the folder copy. The browser copy was saved in Project Backups so you can open it as a copy.',
            'info'
        );
    });

    it('falls back to opening browser copy and detaching folder link if backup write fails on divergent folder choice', async () => {
        const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
        mocks.loadProjectDirectoryBinding.mockResolvedValue({
            projectId: CANONICAL_PROJECT_ID,
            recentKey: 'sourdaw:project:1000',
            root: rootHandle,
        });
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({
                status: 'divergent' as const,
                contentDiffers: true,
                storedRootBytes: new Uint8Array([10, 20, 30]),
                storedProjectName: 'Browser Song',
            })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);
        mocks.confirmUser.mockResolvedValueOnce(true);
        mocks.onWriteProjectBackupRecord = () => {
            throw new Error('QuotaExceededError');
        };

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(mocks.loadCrdtProject).toHaveBeenCalledOnce();
        expect(projectStore.value?.dirty).toBe(true);
        expect(mocks.detachProjectDirectoryLinks).toHaveBeenCalledWith(CANONICAL_PROJECT_ID, 'sourdaw:project:1000');
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Could not back up the browser copy, so the browser copy was opened instead and the project folder was left untouched and unlinked.',
            'warning'
        );
    });

    it('excludes deferred folder durability sources without decoded buffers from importCachedAudioBuffers', async () => {
        const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
        mocks.loadProjectDirectoryBinding.mockResolvedValue({
            projectId: CANONICAL_PROJECT_ID,
            recentKey: 'sourdaw:project:1000',
            root: rootHandle,
        });
        const deferredSource = {
            channelBytes: 16,
            numberOfChannels: 1,
            sampleRate: 48_000,
            readChannel: vi.fn(async () => undefined),
        };
        const directory = makeDirectoryRead({
            decodedAudioBuffers: {},
            decodedDurabilitySources: {
                'buf-deferred': deferredSource,
            },
            compareWithStored: vi.fn(async () => ({ status: 'stored-ahead' as const, contentDiffers: true })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);
        mocks.getCrdtDoc.mockReturnValue({
            tracks: {
                tracks: [{ id: 't1', clips: [{ id: 'c1', audioBufferId: 'buf-deferred' }] }],
            },
        });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(mocks.importCachedAudioBuffers).not.toHaveBeenCalled();
        expect(projectStore.value?.dirty).toBe(true);
        expect(projectStore.value?.loading).toBe(false);
    });

    it('forgets the session folder handle and warns when detachProjectDirectoryLinks rejects on divergent browser choice', async () => {
        const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
        mocks.loadProjectDirectoryBinding.mockResolvedValue({
            projectId: CANONICAL_PROJECT_ID,
            recentKey: 'sourdaw:project:1000',
            root: rootHandle,
        });
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({
                status: 'divergent' as const,
                contentDiffers: true,
                storedRootBytes: new Uint8Array([10, 20, 30]),
                storedProjectName: 'Browser Song',
            })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);
        mocks.confirmUser.mockResolvedValueOnce(false);
        mocks.detachProjectDirectoryLinks.mockRejectedValueOnce(new Error('IDB delete failed'));

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(mocks.forgetProjectDirectoryRootForSession).toHaveBeenCalledWith(CANONICAL_PROJECT_ID);
        expect(mocks.rememberProjectDirectoryRoot).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Opened the browser copy, but this browser could not clear its saved folder link. The folder was unlinked for this session so its edits are preserved.',
            'warning'
        );
    });

    it('detaches the divergent folder link before clearing loading and marking dirty', async () => {
        const rootHandle = { name: 'Folder Song' } as FileSystemDirectoryHandle;
        mocks.loadProjectDirectoryBinding.mockResolvedValue({
            projectId: CANONICAL_PROJECT_ID,
            recentKey: 'sourdaw:project:1000',
            root: rootHandle,
        });
        const directory = makeDirectoryRead({
            compareWithStored: vi.fn(async () => ({
                status: 'divergent' as const,
                contentDiffers: true,
                storedRootBytes: new Uint8Array([10, 20, 30]),
                storedProjectName: 'Browser Song',
            })),
        });
        mocks.prepareProjectDirectoryRead.mockResolvedValue(directory);
        mocks.confirmUser.mockResolvedValueOnce(false);

        const events: string[] = [];
        let stateDuringDetach: { loading: boolean | undefined; dirty: boolean | undefined } | null = null;
        mocks.projectStoreSet.mockImplementation((next: ProjectStoreState) => {
            mocks.projectStoreValue.value = next;
            if (!next.loading && next.dirty) {
                events.push('store:ready-dirty');
            }
        });
        mocks.detachProjectDirectoryLinks.mockImplementationOnce(async () => {
            events.push('detach-folder-link');
            stateDuringDetach = {
                loading: projectStore.value?.loading,
                dirty: projectStore.value?.dirty,
            };
            return { removedProjectLink: true, restore: () => Promise.resolve() };
        });

        await expect(loadProject({ transaction: runProjectLoadTransaction() })).resolves.toBe(true);

        expect(mocks.detachProjectDirectoryLinks).toHaveBeenCalledOnce();
        expect(stateDuringDetach).toEqual({ loading: true, dirty: false });
        expect(events).toEqual(['detach-folder-link', 'store:ready-dirty']);
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.dirty).toBe(true);
    });

    it('skips compareWithStored completely when explicit is true', async () => {
        const compareWithStored = vi.fn();
        const directory = makeDirectoryRead({ compareWithStored });

        await expect(
            loadProject({ directory, explicit: true, transaction: runProjectLoadTransaction() })
        ).resolves.toBe(true);

        expect(compareWithStored).not.toHaveBeenCalled();
        expect(directory.commitDocument).toHaveBeenCalledOnce();
        expect(mocks.loadCrdtProject).not.toHaveBeenCalled();
    });
});
