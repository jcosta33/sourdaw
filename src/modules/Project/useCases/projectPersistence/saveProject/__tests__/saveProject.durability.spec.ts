import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { installFakeIndexedDb } from '../../../../__tests__/fakeIndexedDb';

import type { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';
import type { ProjectStoreState } from '../../../../stores/projectStore';
import type { ExternalPluginCaptureOutcome } from '../captureExternalPluginStates';

const RECENT_KEY = 'sourdaw:project:1700000000000';

// 60 s of 48 kHz stereo float32 = 23,040,000 bytes, which the serializer
// expands to 30,720,000 base64 characters. The exact figure is what makes the
// localStorage ceiling assertion meaningful rather than accidental.
const BASE64_CHARS_FOR_60S_STEREO = Math.ceil((60 * 48_000 * 2 * 4) / 3) * 4;

// localStorage may hold the recent-projects index and pointers only. A recent
// entry is roughly 100 bytes and the index is capped at ten of them, so 8 KiB
// is generous for bounded metadata and orders of magnitude below any project
// document.
const LOCAL_STORAGE_VALUE_CEILING_BYTES = 8 * 1024;

const mocks = vi.hoisted(() => ({
    projectStoreValue: { value: null as ProjectStoreState | null },
    projectStoreSet: vi.fn<(value: ProjectStoreState) => void>(),
    persistCrdtProject: vi.fn<() => Promise<void>>(),
    captureProjectRevision: vi.fn<() => string>(),
    flushAutomergeStorageWrites: vi.fn<() => void>(),
    addToRecentProjects: vi.fn<(name: string, key: string, projectId?: string) => void>(),
    buildProjectData: vi.fn<
        () => Promise<{
            data: unknown;
            requiredAudioBufferIds: readonly string[];
            snapshotRevision: string;
        } | null>
    >(),
    captureExternalPluginStates: vi.fn<() => Promise<ExternalPluginCaptureOutcome>>(),
    loggerWarn: vi.fn<(...args: unknown[]) => void>(),
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
    ensureCachedAudioBuffersDurable: vi.fn<typeof ensureCachedAudioBuffersDurable>(() =>
        Promise.resolve({ status: 'durable', isCurrent: () => true, release: vi.fn() })
    ),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureCachedAudioBuffersDurable: mocks.ensureCachedAudioBuffersDurable,
}));

// The save reads the settled-take count with its snapshot; no take is recorded here.
vi.mock('#/modules/Transport/useCases', () => ({
    countSettledTakes: () => 0,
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

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureDurableDocumentWitness: vi.fn(() => ''),
    captureProjectIdentity: () => 'project-identity',
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    exportSdawFile: vi.fn(() => {
        throw new Error('Unexpected directory document export in this fixture');
    }),
    captureProjectRevision: mocks.captureProjectRevision,
    persistCrdtProject: mocks.persistCrdtProject,
}));

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>()),
    flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites,
}));

vi.mock('../../../recentProjects/addToRecentProjects', () => ({
    addToRecentProjects: mocks.addToRecentProjects,
}));

vi.mock('../captureExternalPluginStates', () => ({
    captureExternalPluginStates: mocks.captureExternalPluginStates,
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
        // A canonical identity is the steady-state precondition: every project
        // created or loaded by this build carries one. Without it,
        // migrateActiveProjectIdentity (the real one runs in this spec) mints
        // and persists an identity before serialization, so the
        // build → persist → capture ordering asserted below no longer holds.
        projectId: '11111111-2222-4333-8444-555555555555',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        dirty: true,
        loading: false,
    } as unknown as ProjectStoreState;
}

function makeProjectDataWithSixtySecondsOfStereoAudio(): {
    data: unknown;
    requiredAudioBufferIds: readonly string[];
    snapshotRevision: string;
} {
    return {
        data: {
            version: 1,
            meta: { name: 'My Song', createdAt: 1700000000000, updatedAt: 1700000000000 },
            audioBuffers: {
                'buffer-1': {
                    sampleRate: 48_000,
                    length: 60 * 48_000,
                    numberOfChannels: 2,
                    channels: ['A'.repeat(BASE64_CHARS_FOR_60S_STEREO)],
                },
            },
        },
        requiredAudioBufferIds: ['buffer-1'],
        snapshotRevision: 'saved-revision',
    };
}

async function importSaveProject(): Promise<() => Promise<boolean>> {
    const module = await import('../saveProject');
    return module.saveProject;
}

describe('saveProject durability', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.resetModules();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        localStorage.clear();
        mocks.projectStoreValue.value = makeProject();
        mocks.persistCrdtProject.mockResolvedValue(undefined);
        mocks.captureProjectRevision.mockReturnValue('saved-revision');
        mocks.flushAutomergeStorageWrites.mockImplementation(() => undefined);
        mocks.captureExternalPluginStates.mockResolvedValue({ rejectedPlugins: [] });
        mocks.buildProjectData.mockResolvedValue({
            data: {
                version: 1,
                meta: {
                    name: 'My Song',
                    projectId: '11111111-2222-4333-8444-555555555555',
                    updatedAt: 1700000000000,
                },
            },
            requiredAudioBufferIds: [],
            snapshotRevision: 'saved-revision',
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    // Scale evidence: runs the real writeNamedProjectJsonByKey against a fake
    // IndexedDB with an oversized payload.
    //
    // Note on mutation: restoring the dual-write does NOT red this test, and
    // that is the defect rather than a gap. A 30 MB value blows the
    // localStorage quota, `setItem` throws, and the restored `catch` swallows
    // it — which is precisely how the mirror froze in production. The
    // mutation-reddable guard for this path is the small-project save below,
    // where the write succeeds and is therefore observable.
    it('writes no project content to localStorage when saving 60 seconds of stereo audio', async () => {
        const controls = installFakeIndexedDb();
        mocks.buildProjectData.mockResolvedValue(makeProjectDataWithSixtySecondsOfStereoAudio());
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(true);

        // Pins the fixture: the snapshot really is oversized, so the ceiling
        // below cannot be satisfied by an accidentally tiny project.
        expect(controls.values.get(RECENT_KEY)?.length ?? 0).toBeGreaterThan(30_000_000);

        expect(localStorage.getItem(RECENT_KEY)).toBeNull();
        for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index);
            if (key === null) {
                continue;
            }
            const value = localStorage.getItem(key) ?? '';
            expect(value.length).toBeLessThanOrEqual(LOCAL_STORAGE_VALUE_CEILING_BYTES);
        }
    });

    // Mutation: reverting saveProject to call writeNamedProjectJsonByKey
    // without awaiting it reds `resolves.toBe(false)` and
    // `expect(addToRecentProjects).not.toHaveBeenCalled()`.
    it('reports failure and lists nothing when the snapshot transaction aborts', async () => {
        const controls = installFakeIndexedDb();
        controls.abortWrites();
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(controls.values.has(RECENT_KEY)).toBe(false);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
    });

    it('waits for the required-audio barrier before persisting or clearing dirty', async () => {
        installFakeIndexedDb();
        const pending = Promise.withResolvers<{
            status: 'durable';
            isCurrent: () => boolean;
            release: () => void;
        }>();
        const release = vi.fn();
        mocks.buildProjectData.mockResolvedValue({
            data: { version: 1, meta: { name: 'My Song' } },
            requiredAudioBufferIds: ['required-buffer'],
            snapshotRevision: 'saved-revision',
        });
        mocks.ensureCachedAudioBuffersDurable.mockReturnValueOnce(pending.promise);
        const saveProject = await importSaveProject();

        const saving = saveProject();
        await vi.waitFor(() =>
            expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledWith(['required-buffer'], undefined, {
                preferWorkerRead: true,
            })
        );
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));

        pending.resolve({ status: 'durable', isCurrent: () => true, release });
        await expect(saving).resolves.toBe(true);
        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledTimes(2);
        expect(mocks.ensureCachedAudioBuffersDurable.mock.calls[1]?.[0]).toEqual(['required-buffer']);
        expect(mocks.ensureCachedAudioBuffersDurable.mock.calls[1]?.[1]).toBeDefined();
        expect(mocks.ensureCachedAudioBuffersDurable.mock.calls[1]?.[2]).toEqual({ preferWorkerRead: true });
        expect(release).toHaveBeenCalledOnce();
    });

    it('forwards every required audio ID to the durability barrier', async () => {
        installFakeIndexedDb();
        const requiredIds = ['first-required-buffer', 'second-required-buffer'];
        mocks.buildProjectData.mockResolvedValue({
            data: { version: 1, meta: { name: 'My Song' } },
            requiredAudioBufferIds: requiredIds,
            snapshotRevision: 'saved-revision',
        });
        mocks.ensureCachedAudioBuffersDurable.mockImplementationOnce(async (ids) => {
            if (ids.includes('second-required-buffer')) {
                return { status: 'failed', failedIds: ['second-required-buffer'] };
            }
            return { status: 'durable', isCurrent: () => true, release: vi.fn() };
        });
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledWith(requiredIds, undefined, {
            preferWorkerRead: true,
        });
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('reports failure and remains dirty when a required audio source cannot be made durable', async () => {
        installFakeIndexedDb();
        mocks.buildProjectData.mockResolvedValue({
            data: { version: 1, meta: { name: 'My Song' } },
            requiredAudioBufferIds: ['missing-buffer'],
            snapshotRevision: 'saved-revision',
        });
        mocks.ensureCachedAudioBuffersDurable.mockResolvedValueOnce({
            status: 'failed',
            failedIds: ['missing-buffer'],
        });
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('keeps the project dirty after durable persistence when plugin capture was rejected', async () => {
        installFakeIndexedDb();
        mocks.captureExternalPluginStates.mockResolvedValue({ rejectedPlugins: ['Serum'] });
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.ensureCachedAudioBuffersDurable).toHaveBeenCalledTimes(2);
        expect(mocks.persistCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.addToRecentProjects).toHaveBeenCalledOnce();
        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: true, identityPersistencePending: false })
        );
    });

    it('keeps the project dirty and tells the user when the whole plugin capture throws', async () => {
        installFakeIndexedDb();
        mocks.captureExternalPluginStates.mockRejectedValue(new Error('plugin host gone'));
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.persistCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: true, identityPersistencePending: false })
        );
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('unsaved changes'), 'warning');
    });

    // The project already reads dirty while it saves, so markDirty cannot carry
    // a plugin edit made after its state was read; the edit count does.
    it('keeps the project dirty when a plugin reports an edit while the save writes', async () => {
        installFakeIndexedDb();
        const saveProject = await importSaveProject();
        const { pluginStateEditCount } = await import('../pluginStateEditCount');
        const persisting = Promise.withResolvers<void>();
        mocks.persistCrdtProject.mockReturnValue(persisting.promise);

        const saving = saveProject();
        await vi.waitFor(() => expect(mocks.persistCrdtProject).toHaveBeenCalledOnce());
        pluginStateEditCount.record();
        persisting.resolve();

        await expect(saving).resolves.toBe(true);
        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: true, identityPersistencePending: false })
        );
    });

    it('clears dirty when every plugin edit was reported before the save began', async () => {
        installFakeIndexedDb();
        const saveProject = await importSaveProject();
        const { pluginStateEditCount } = await import('../pluginStateEditCount');
        pluginStateEditCount.record();

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.projectStoreSet).toHaveBeenLastCalledWith(
            expect.objectContaining({ dirty: false, identityPersistencePending: false })
        );
    });

    it('releases the receipt and refuses completion when audio changes during document persistence', async () => {
        installFakeIndexedDb();
        let receiptCurrent = true;
        const preflightRelease = vi.fn();
        const lockedRelease = vi.fn();
        mocks.ensureCachedAudioBuffersDurable
            .mockResolvedValueOnce({ status: 'durable', isCurrent: () => true, release: preflightRelease })
            .mockResolvedValueOnce({
                status: 'durable',
                isCurrent: () => receiptCurrent,
                release: lockedRelease,
            });
        mocks.persistCrdtProject.mockImplementation(async () => {
            receiptCurrent = false;
        });
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
        expect(preflightRelease).toHaveBeenCalledOnce();
        expect(lockedRelease).toHaveBeenCalledOnce();
    });

    it('refuses recent publication when audio changes during the named-project transaction', async () => {
        const controls = installFakeIndexedDb();
        controls.pauseWriteSettlements();
        let receiptCurrent = true;
        const preflightRelease = vi.fn();
        const lockedRelease = vi.fn();
        mocks.ensureCachedAudioBuffersDurable
            .mockResolvedValueOnce({ status: 'durable', isCurrent: () => true, release: preflightRelease })
            .mockResolvedValueOnce({
                status: 'durable',
                isCurrent: () => receiptCurrent,
                release: lockedRelease,
            });
        const saveProject = await importSaveProject();

        const saving = saveProject();
        await vi.waitFor(() => expect(controls.pendingWriteSettlementCount()).toBe(1));
        expect(controls.values.has(RECENT_KEY)).toBe(false);
        receiptCurrent = false;
        controls.releaseNextWriteSettlement();

        await expect(saving).resolves.toBe(false);

        expect(controls.values.has(RECENT_KEY)).toBe(true);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
        expect(preflightRelease).toHaveBeenCalledOnce();
        expect(lockedRelease).toHaveBeenCalledOnce();
    });

    // The listed-project-points-at-nothing case: buildProjectData returns
    // null, so no snapshot exists under the recent key, yet the entry was still
    // recorded. Mutation: making the addToRecentProjects call unconditional
    // again reds `expect(addToRecentProjects).not.toHaveBeenCalled()`.
    it('reports failure and lists nothing when no snapshot could be built', async () => {
        const controls = installFakeIndexedDb();
        mocks.buildProjectData.mockResolvedValue(null);
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(controls.values.has(RECENT_KEY)).toBe(false);
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('refuses a snapshot whose serialized revision is already superseded', async () => {
        installFakeIndexedDb();
        mocks.buildProjectData.mockResolvedValue({
            data: { version: 1, meta: { name: 'My Song' } },
            requiredAudioBufferIds: [],
            snapshotRevision: 'serialized-revision',
        });
        mocks.captureProjectRevision.mockReturnValue('newer-revision');
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.ensureCachedAudioBuffersDurable).not.toHaveBeenCalled();
        expect(mocks.persistCrdtProject).not.toHaveBeenCalled();
        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('rejects the saved snapshot when project truth changes while it is being written', async () => {
        installFakeIndexedDb();
        mocks.captureProjectRevision
            .mockReturnValueOnce('saved-revision')
            .mockReturnValueOnce('saved-revision')
            .mockReturnValueOnce('newer-revision');
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(false);

        expect(mocks.addToRecentProjects).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
    });

    it('validates the revision produced by project serialization before persistence', async () => {
        installFakeIndexedDb();
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(true);

        const buildOrder = mocks.buildProjectData.mock.invocationCallOrder[0];
        const flushOrder = mocks.flushAutomergeStorageWrites.mock.invocationCallOrder[0];
        const captureOrder = mocks.captureProjectRevision.mock.invocationCallOrder[0];
        const persistOrder = mocks.persistCrdtProject.mock.invocationCallOrder[0];
        // Build returns its own revision. Save flushes queued writes and checks
        // that revision before it starts either durability barrier.
        expect(buildOrder ?? 0).toBeLessThan(flushOrder ?? 0);
        expect(flushOrder ?? 0).toBeLessThan(captureOrder ?? 0);
        expect(captureOrder ?? 0).toBeLessThan(persistOrder ?? 0);
    });

    it('records the recent entry pointing at a snapshot that exists, and mirrors nothing', async () => {
        const controls = installFakeIndexedDb();
        const saveProject = await importSaveProject();

        await expect(saveProject()).resolves.toBe(true);

        expect(mocks.addToRecentProjects).toHaveBeenCalledWith(
            'My Song',
            RECENT_KEY,
            '11111111-2222-4333-8444-555555555555'
        );
        expect(controls.values.get(RECENT_KEY)).toBe(
            JSON.stringify({
                version: 1,
                meta: {
                    name: 'My Song',
                    projectId: '11111111-2222-4333-8444-555555555555',
                    updatedAt: 1700000000000,
                },
            })
        );
        expect(localStorage.getItem(RECENT_KEY)).toBeNull();
    });
});
