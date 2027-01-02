import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { installFakeIndexedDb } from '../../../../__tests__/fakeIndexedDb';
import { CURRENT_PROJECT_VERSION, type ProjectData } from '../../../../models/ProjectData';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { saveProject } from '../saveProject';

import type { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import type { inspectCurrentAgentProjectRepairState } from '#/modules/CrdtDocument/useCases';
import type { ProjectStoreState } from '../../../../stores/projectStore';
import type { BuiltProjectData } from '../../fileIO/buildProjectData';

type ProjectRepairState = Exclude<ReturnType<typeof inspectCurrentAgentProjectRepairState>, null>;

const PROJECT_AUDIO_STORAGE_LOCK_NAME = 'sourdaw:project-audio-storage';

const mocks = vi.hoisted(() => {
    const repairState: { value: ProjectRepairState | null } = { value: null };

    return {
        projectStoreValue: { value: null as ProjectStoreState | null },
        projectStoreSet: vi.fn<(value: ProjectStoreState) => void>(),
        persistCrdtProject: vi.fn<() => Promise<void>>(),
        captureProjectIdentity: vi.fn<() => string>(),
        captureProjectRevision: vi.fn<() => string>(),
        addToRecentProjects: vi.fn<(name: string, key: string) => void>(),
        loggerWarn: vi.fn<(...args: unknown[]) => void>(),
        notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
        buildProjectData: vi.fn<() => Promise<BuiltProjectData | null>>(),
        flushAutomergeStorageWrites: vi.fn<() => void>(),
        migrateActiveProjectIdentity: vi.fn(() => Promise.resolve(false)),
        repairState,
        actionHistory: { value: null },

        writeNamedProjectJsonByKey: vi.fn<(key: string, json: string, branchBundle?: unknown) => Promise<void>>(),
        ensureCachedAudioBuffersDurable: vi.fn<typeof ensureCachedAudioBuffersDurable>(() =>
            Promise.resolve({ status: 'durable', isCurrent: () => true, release: vi.fn() })
        ),
    };
});

vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureCachedAudioBuffersDurable: mocks.ensureCachedAudioBuffersDurable,
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    isExternalPluginDeviceType: (deviceType: string) => deviceType === 'external-plugin',
}));

// The save reads the settled-take count with its snapshot; no take is recorded here.
vi.mock('#/modules/Transport/useCases', () => ({
    countSettledTakes: () => 0,
}));

vi.mock('../../migrateActiveProjectIdentity', () => ({
    migrateActiveProjectIdentity: mocks.migrateActiveProjectIdentity,
}));
vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>()),
    flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites,
}));

vi.mock('../../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        set: mocks.projectStoreSet,
    },
}));

vi.mock('#/modules/Collaboration/useCases', () => ({
    captureProjectOriginalMedia: vi.fn(() => {
        throw new Error('Unexpected original media capture in this fixture');
    }),
}));
vi.mock('../collectProjectDirectoryPcm', () => ({
    collectProjectDirectoryPcm: vi.fn(() => {
        throw new Error('Unexpected directory PCM capture in this fixture');
    }),
}));
vi.mock('../../fileIO/exportProjectFile', () => ({
    exportProjectFile: vi.fn(() => Promise.resolve('written')),
}));
vi.mock('../buildPreparedProjectSaveData', () => ({
    buildPreparedProjectSaveData: async () => {
        const project = mocks.projectStoreValue.value;
        if (project) {
            mocks.projectStoreSet({ ...project, updatedAt: Date.now(), dirty: true });
        }
        const built = await mocks.buildProjectData();
        if (!built) {
            throw new Error('Project snapshot could not be built');
        }
        return { built, settledTakesAtSnapshot: 0 };
    },
}));

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    captureDurableDocumentWitness: vi.fn(() => ''),
    captureProjectIdentity: mocks.captureProjectIdentity,
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    exportSdawFile: vi.fn(() => {
        throw new Error('Unexpected directory document export in this fixture');
    }),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRevision: mocks.captureProjectRevision,
    persistCrdtProject: mocks.persistCrdtProject,
}));
vi.mock('#/modules/CrdtDocument/stores', () => ({
    agentProjectRepairStateStore: mocks.repairState,
    actionHistoryStore: mocks.actionHistory,
    branchStore: { value: null },
    captureProjectIdentity: vi.fn(() => 'project-identity'),
    captureProjectRootIdentity: vi.fn(() => 'project-root-identity'),
}));

vi.mock('../../../../repositories/project/writeNamedProjectJsonByKey', () => ({
    writeNamedProjectJsonByKey: mocks.writeNamedProjectJsonByKey,
}));

vi.mock('../../../recentProjects/addToRecentProjects', () => ({
    addToRecentProjects: mocks.addToRecentProjects,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: mocks.loggerWarn },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

function makeProject(): ProjectStoreState {
    return {
        name: 'My Song',
        projectId: '11111111-2222-4333-8444-555555555555',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        dirty: true,
        loading: false,
    } as unknown as ProjectStoreState;
}

function makeProjectData(): ProjectData {
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            name: 'My Song',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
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

function mockBuiltProjectData(snapshotRevision = 'saved-revision'): void {
    mocks.buildProjectData.mockResolvedValue({
        data: makeProjectData(),
        missingBufferCount: 0,
        requiredAudioBufferIds: [],
        snapshotRevision,
    });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
        settle = resolve;
    });
    return { promise, resolve: settle };
}

describe('saveProject', () => {
    let lockManager: ReturnType<typeof createControlledLockManager>;

    beforeEach(() => {
        vi.clearAllMocks();
        lockManager = createControlledLockManager();
        vi.stubGlobal('navigator', { ...navigator, locks: lockManager.locks });
        installFakeIndexedDb();
        mocks.projectStoreValue.value = makeProject();
        mocks.persistCrdtProject.mockResolvedValue(undefined);
        mocks.captureProjectIdentity.mockReturnValue('project-identity');
        mocks.captureProjectRevision.mockReturnValue('saved-revision');
        mockBuiltProjectData();
        mocks.flushAutomergeStorageWrites.mockImplementation(() => undefined);
        mocks.migrateActiveProjectIdentity.mockResolvedValue(false);
        mocks.repairState.value = null;
        mocks.actionHistory.value = null;
        mocks.writeNamedProjectJsonByKey.mockResolvedValue(undefined);
        projectLoadFailureStore.set(null);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    /**
     * `projectStore` names the project; the other stores hold its data. After a
     * load replaced the CRDT authority and then failed, those two disagree:
     * `projectStore` still carries the previous project's `createdAt` (its
     * metadata write was in the batch that never ran) while everything else
     * holds the projection default. A save then keys the recent entry to the
     * user's real project and writes the emptied stores into it.
     *
     * No user is needed to trigger it: `dirty` is still true and `stopPlayback`
     * already ran, so the 30 s autosave interval in `useAppInitialization`
     * fires on its own within half a minute of the failure surface appearing.
     */
    it('writes nothing while a failed load has left the stores unrelated to the project', async () => {
        projectLoadFailureStore.set({ message: 'session gone', projectName: 'Song B' });

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.buildProjectData).not.toHaveBeenCalled();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalled();
    });

    it('keys the recent-project entry by the stable project id, not the display name', async () => {
        void saveProject();

        await vi.waitFor(() => {
            expect(mocks.addToRecentProjects).toHaveBeenCalledTimes(1);
        });
        const first_call = mocks.addToRecentProjects.mock.calls[0];
        if (!first_call) {
            throw new Error('expected an addToRecentProjects call');
        }
        const [, key] = first_call;
        // A rename changes name but not createdAt; the key must be stable across it.
        expect(key).toBe('sourdaw:project:1700000000000');
        expect(key).not.toContain('My Song');
    });

    it('clears identity persistence pending only after the exact project revision has saved', async () => {
        mocks.projectStoreValue.value = { ...makeProject(), identityPersistencePending: true };

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: false, identityPersistencePending: false })
        );
    });

    it('clears the dirty state when an explicit save cannot open a folder picker', async () => {
        const picker = vi.fn(() => Promise.reject(new DOMException('The user aborted a request.', 'AbortError')));
        Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: picker });
        try {
            await expect(saveProject({ requestFolderSelection: true })).resolves.toBe(true);

            expect(picker).toHaveBeenCalledTimes(1);
            expect(mocks.persistCrdtProject).toHaveBeenCalledTimes(1);
            expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(1);
            expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false }));
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(window, 'showDirectoryPicker');
        }
    });

    it('saves the named project when no folder is offered or bound', async () => {
        const picker = vi.fn(() => {
            throw new Error('Unexpected folder picker for a background save');
        });
        Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: picker });
        try {
            await expect(saveProject()).resolves.toBe(true);

            expect(picker).not.toHaveBeenCalled();
            expect(mocks.persistCrdtProject).toHaveBeenCalledTimes(1);
            expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(1);
            expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false }));
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(window, 'showDirectoryPicker');
        }
    });

    it('finishes identity migration before building a versioned snapshot', async () => {
        let finishMigration: (() => void) | undefined;
        mocks.migrateActiveProjectIdentity.mockReturnValue(
            new Promise<boolean>((resolve) => {
                finishMigration = () => resolve(true);
            })
        );

        const saving = saveProject();
        expect(mocks.migrateActiveProjectIdentity).toHaveBeenCalledOnce();
        expect(mocks.buildProjectData).not.toHaveBeenCalled();

        finishMigration?.();
        await expect(saving).resolves.toBe(true);
        expect(mocks.buildProjectData).toHaveBeenCalledOnce();
    });

    it('does not start an ordinary Save while a project replacement is loading', async () => {
        mocks.projectStoreValue.value = { ...makeProject(), loading: true };

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.migrateActiveProjectIdentity).not.toHaveBeenCalled();
        expect(mocks.buildProjectData).not.toHaveBeenCalled();
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
    });

    it('does not build a snapshot for the successor document when identity moves during migration', async () => {
        const migration = Promise.withResolvers<boolean>();
        mocks.migrateActiveProjectIdentity.mockReturnValue(migration.promise);

        const saving = saveProject();
        expect(mocks.migrateActiveProjectIdentity).toHaveBeenCalledOnce();
        // The metadata can still name the old project while document authority has switched.
        mocks.captureProjectIdentity.mockReturnValue('successor-document');
        migration.resolve(true);

        await expect(saving).resolves.toBe(false);
        expect(mocks.buildProjectData).not.toHaveBeenCalled();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
    });

    it('keeps the successor untouched when document identity changes after snapshot before PCM admission', async () => {
        const release = vi.fn();
        const preflight = Promise.withResolvers<Awaited<ReturnType<typeof ensureCachedAudioBuffersDurable>>>();
        mocks.ensureCachedAudioBuffersDurable.mockReturnValueOnce(preflight.promise);

        const saving = saveProject();
        await vi.waitFor(() => expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce());
        mocks.captureProjectIdentity.mockReturnValue('successor-document');
        preflight.resolve({ status: 'durable', isCurrent: () => true, release });

        await expect(saving).resolves.toBe(false);
        expect(release).toHaveBeenCalledOnce();
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('revalidates snapshot authority after waiting for the storage lock', async () => {
        const held = deferred();
        const holder = lockManager.locks.request(
            PROJECT_AUDIO_STORAGE_LOCK_NAME,
            { mode: 'exclusive' },
            async () => held.promise
        );

        const saving = saveProject();
        await vi.waitFor(() =>
            expect(lockManager.requestedNames.filter((name) => name === PROJECT_AUDIO_STORAGE_LOCK_NAME)).toHaveLength(
                2
            )
        );
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledWith([], undefined, { preferWorkerRead: true });

        mocks.projectStoreValue.value = { ...makeProject(), createdAt: 1700000000001 };
        held.resolve();
        await holder;

        await expect(saving).resolves.toBe(false);
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
    });

    it('refuses a preflight receipt invalidated while Save waits for the storage lock', async () => {
        const held = deferred();
        const holder = lockManager.locks.request(
            PROJECT_AUDIO_STORAGE_LOCK_NAME,
            { mode: 'exclusive' },
            async () => held.promise
        );
        let receiptCurrent = true;
        const release = vi.fn();
        mocks.ensureCachedAudioBuffersDurable.mockResolvedValueOnce({
            status: 'durable',
            isCurrent: () => receiptCurrent,
            release,
        });

        const saving = saveProject();
        await vi.waitFor(() =>
            expect(lockManager.requestedNames.filter((name) => name === PROJECT_AUDIO_STORAGE_LOCK_NAME)).toHaveLength(
                2
            )
        );
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        receiptCurrent = false;
        held.resolve();
        await holder;

        await expect(saving).resolves.toBe(false);
        expect(release).toHaveBeenCalledOnce();
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
    });

    it('reports failure before PCM or project persistence when Web Locks are unavailable', async () => {
        vi.stubGlobal('navigator', { ...navigator, locks: undefined });

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledOnce();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
    });

    it('clears a migrated project only after validating its post-migration identity', async () => {
        mocks.projectStoreValue.value = {
            ...makeProject(),
            projectId: undefined,
            identityPersistencePending: true,
        };
        mocks.projectStoreSet.mockImplementation((value) => {
            mocks.projectStoreValue.value = value;
        });
        mocks.migrateActiveProjectIdentity.mockImplementation(async () => {
            const current = mocks.projectStoreValue.value;
            if (current !== null) {
                mocks.projectStoreValue.value = { ...current, projectId: 'migrated-project' };
            }
            return true;
        });

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({
                projectId: 'migrated-project',
                dirty: false,
                identityPersistencePending: false,
            })
        );
    });

    it('does not record a recent-project entry when CRDT persistence rejects', async () => {
        mocks.persistCrdtProject.mockRejectedValue(new Error('disk full'));

        void saveProject();

        await vi.waitFor(() => {
            expect(mocks.loggerWarn).toHaveBeenCalled();
        });
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
    });

    it('records a recent-project entry only after CRDT persistence succeeds', async () => {
        let resolvePersist: (() => void) | undefined;
        mocks.persistCrdtProject.mockReturnValue(
            new Promise<void>((resolve) => {
                resolvePersist = resolve;
            })
        );

        void saveProject();

        // Not recorded synchronously before persistence settles.
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();

        resolvePersist?.();

        await vi.waitFor(() => {
            expect(mocks.addToRecentProjects).toHaveBeenCalledTimes(1);
        });
    });

    it('rejects a snapshot when repair becomes required during CRDT persistence', async () => {
        let resolvePersist: (() => void) | undefined;
        mocks.persistCrdtProject.mockReturnValue(
            new Promise<void>((resolve) => {
                resolvePersist = resolve;
            })
        );

        const saving = saveProject();
        await vi.waitFor(() => {
            expect(mocks.persistCrdtProject).toHaveBeenCalledTimes(1);
        });
        mocks.repairState.value = {
            audioGraphValid: true,
            detectedRevision: 'repair-entered-during-crdt-persist',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        };
        resolvePersist?.();

        await expect(saving).resolves.toBe(false);
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('rejects a snapshot when project truth changes after build while CRDT persistence is pending', async () => {
        let revision = 'built-revision';
        let resolvePersist: (() => void) | undefined;
        mockBuiltProjectData(revision);
        mocks.captureProjectRevision.mockImplementation(() => revision);
        mocks.persistCrdtProject.mockReturnValue(
            new Promise<void>((resolve) => {
                resolvePersist = resolve;
            })
        );

        const saving = saveProject();
        await vi.waitFor(() => {
            expect(mocks.persistCrdtProject).toHaveBeenCalledTimes(1);
        });

        revision = 'edited-revision';
        resolvePersist?.();

        await expect(saving).resolves.toBe(false);
        expect(mocks.writeNamedProjectJsonByKey).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('rejects completion when repair becomes required during the named snapshot write', async () => {
        let resolveWrite: (() => void) | undefined;
        mocks.writeNamedProjectJsonByKey.mockReturnValue(
            new Promise<void>((resolve) => {
                resolveWrite = resolve;
            })
        );

        const saving = saveProject();
        await vi.waitFor(() => {
            expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(1);
        });
        mocks.repairState.value = {
            audioGraphValid: true,
            detectedRevision: 'repair-entered-during-named-snapshot-write',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        };
        resolveWrite?.();

        await expect(saving).resolves.toBe(false);
        expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(1);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('resolves true once persistence succeeds', async () => {
        await expect(saveProject()).resolves.toBe(true);
    });

    it('clears the dirty flag once persistence succeeds and the revision is unchanged', async () => {
        // Every revision capture returns the same value, modelling a save with
        // no concurrent edit before or during either durable write.
        mockBuiltProjectData('same-revision');
        mocks.captureProjectRevision.mockReturnValue('same-revision');
        await saveProject();

        expect(mocks.projectStoreSet).toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('rejects a committed snapshot that became stale during the named JSON write', async () => {
        let revision = 'snapshot-revision';
        let resolveWrite: (() => void) | undefined;
        mockBuiltProjectData(revision);
        mocks.captureProjectRevision.mockImplementation(() => revision);
        mocks.writeNamedProjectJsonByKey.mockReturnValue(
            new Promise<void>((resolve) => {
                resolveWrite = resolve;
            })
        );

        const saving = saveProject();
        await vi.waitFor(() => {
            expect(mocks.writeNamedProjectJsonByKey).toHaveBeenCalledTimes(1);
        });
        revision = 'post-write-revision';
        resolveWrite?.();

        await expect(saving).resolves.toBe(false);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('notifies and resolves false when persistence fails', async () => {
        const failure = new Error('idb write failed');
        mocks.persistCrdtProject.mockRejectedValue(failure);

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.loggerWarn).toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
    });

    it('suppresses the Save failed notification when outgoingProject.shouldContinue turns false before failure', async () => {
        let shouldContinue = true;
        const persist = Promise.withResolvers<void>();
        mocks.persistCrdtProject.mockReturnValueOnce(persist.promise);

        const saving = saveProject({ outgoingProject: { shouldContinue: () => shouldContinue } });
        await vi.waitFor(() => expect(mocks.persistCrdtProject).toHaveBeenCalledTimes(1));

        shouldContinue = false;
        persist.reject(new Error('late idb failure'));

        await expect(saving).resolves.toBe(false);
        expect(mocks.loggerWarn).toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
    });

    it('still notifies Save failed when outgoingProject.shouldContinue remains true on failure', async () => {
        mocks.persistCrdtProject.mockRejectedValueOnce(new Error('disk full'));

        await expect(saveProject({ outgoingProject: { shouldContinue: () => true } })).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
    });

    it('suppresses the plugin-capture warning toast when outgoingProject.shouldContinue turns false', async () => {
        const captureModule = await import('../captureExternalPluginStates');
        let shouldContinue = true;
        const captureEntered = Promise.withResolvers<void>();
        const captureGate = Promise.withResolvers<void>();
        const captureSpy = vi.spyOn(captureModule, 'captureExternalPluginStates').mockImplementationOnce(async () => {
            captureEntered.resolve();
            await captureGate.promise;
            throw new Error('plugin host gone');
        });

        const saving = saveProject({ outgoingProject: { shouldContinue: () => shouldContinue } });
        await captureEntered.promise;
        shouldContinue = false;
        captureGate.resolve();

        await expect(saving).resolves.toBe(false);
        expect(captureSpy).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});
