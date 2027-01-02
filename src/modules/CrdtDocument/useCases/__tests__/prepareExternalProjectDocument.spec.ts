import { change, clone, getAllChanges, getHeads, init, save } from '@automerge/automerge';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { fillAgentProjectInspectionPort } from '../../__tests__/fillRegisteredPorts';
import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStateAuthority } from '../../repositories/branchStateAuthority';
import { branchStateEnvelopeStorage } from '../../repositories/branchStateEnvelopeStorage';
import { openDatabase } from '../../repositories/crdtPersistence/helpers';
import { loadPersistenceSnapshotFromIdb } from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { saveAllToIdb } from '../../repositories/crdtPersistence/saveAllToIdb';
import { branchStore, createDefaultBranchStoreState } from '../../stores/branchStore';
import { beginPersistenceReplacement } from '../beginPersistenceReplacement';
import { captureProjectRootIdentity } from '../captureProjectRootIdentity';
import { compactProject } from '../compactProject';
import { branchSwitchTransport } from '../crdtBranching/branchSwitchTransport';
import { forkProjectBranch } from '../crdtBranching/forkProjectBranch';
import { switchBranch } from '../crdtBranching/switchBranch';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { isNewerDocumentVersionError } from '../isNewerDocumentVersionError';
import { prepareExternalProjectDocument } from '../prepareExternalProjectDocument';
import { kernelSlotProjections, projectSlotProjectionRegistry } from '../projection/projectSlotProjections';
import { registerCrdtStorageRuntime } from '../registerCrdtStorageRuntime';
import { encodeSdawFile } from '../sdawFileFormat/encodeSdawFile';
import { sessionUndoWitnessStampPort } from '../sessionUndoWitnessStampPort';
import { whenBranchStateSettled } from '../whenBranchStateSettled';

class UnavailableWorker {
    constructor() {
        throw new Error('Worker unavailable in focused document test');
    }
}

const projectId = '00000000-0000-4000-8000-000000000001';

const testBranchSwitchTransport = {
    isIdle: () => true,
    stop: () => Promise.resolve(),
    hasActiveRecording: () => false,
    stopRecording: () => Promise.resolve(),
};

const testProjectSlotProjections = [
    kernelSlotProjections.actionHistory,
    kernelSlotProjections.commandBatchIdempotency,
] as const;

function configureRealBranchingPorts(): void {
    registerCrdtStorageRuntime();
    fillAgentProjectInspectionPort();
    branchSwitchTransport.configure(testBranchSwitchTransport);
    projectSlotProjectionRegistry.configure(testProjectSlotProjections);
}

describe('external project document preflight and commit', () => {
    beforeEach(() => {
        // App boot fills the Command port. This fixture enters persistence directly.
        vi.spyOn(sessionUndoWitnessStampPort, 'stamp').mockImplementation(() => undefined);
        localStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('Worker', UnavailableWorker);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        automergeRepository.reset();
        beginPersistenceReplacement({ epoch: crypto.randomUUID(), old: null });
        branchStore.set(createDefaultBranchStoreState());
        automergeRepository.createProject('outgoing');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId: '00000000-0000-4000-8000-000000000002' };
            root.outgoing = true;
        });
    });

    afterEach(() => {
        configureAutomergeStoragePort(null);
        vi.restoreAllMocks();
        automergeRepository.reset();
        beginPersistenceReplacement({ epoch: crypto.randomUUID(), old: null });
        branchStore.set(createDefaultBranchStoreState());
        localStorage.clear();
        vi.unstubAllGlobals();
    });

    it('rejects corrupt bytes and a different project identity before changing the open document', async () => {
        const before = captureProjectRootIdentity();
        await expect(prepareExternalProjectDocument(new Uint8Array([1, 2, 3]), projectId)).rejects.toThrow();
        expect(captureProjectRootIdentity()).toBe(before);
        const mismatched = encodeSdawFile(automergeRepository.saveAll());
        await expect(prepareExternalProjectDocument(mismatched, projectId)).rejects.toThrow('identity differs');
        expect(captureProjectRootIdentity()).toBe(before);
    });

    it('loads the validated exact change graph only after the current transition commits', async () => {
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.take = 1;
        });
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.take = 2;
        });
        const source = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!source) {
            throw new Error('Expected the source document');
        }
        const sourceHeads = getHeads(source);
        const sourceChanges = getAllChanges(source).length;
        const bytes = encodeSdawFile(automergeRepository.saveAll());
        const prepared = await prepareExternalProjectDocument(bytes, projectId);
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.outgoing = 'later edit';
        });
        const before = captureProjectRootIdentity();
        await expect(prepared.commit({ isQuietAtSwitch: () => false })).resolves.toEqual({
            status: 'transport-active',
        });
        expect(branchStateEnvelopeStorage.read()).toBeNull();
        expect(captureProjectRootIdentity()).toBe(before);
        await expect(prepared.commit({ isQuietAtSwitch: () => true })).resolves.toMatchObject({
            status: 'replaced',
            finalize: expect.any(Function),
        });
        const reopened = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!reopened) {
            throw new Error('Expected the reopened document');
        }
        expect(getHeads(reopened)).toEqual(sourceHeads);
        expect(getAllChanges(reopened)).toHaveLength(sourceChanges);
        expect(reopened.take).toBe(2);
        expect(reopened.outgoing).toBe(true);
    });

    it('exposes the root track references from the validated bytes before commit', async () => {
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.tracks = { tracks: [{ id: 'track', clips: [{ id: 'clip', audioBufferId: 'missing-pcm' }] }] };
        });
        const before = captureProjectRootIdentity();
        const prepared = await prepareExternalProjectDocument(encodeSdawFile(automergeRepository.saveAll()), projectId);
        expect(prepared.rootMediaSlots.tracks).toMatchObject({
            tracks: [{ clips: [{ audioBufferId: 'missing-pcm' }] }],
        });
        expect(captureProjectRootIdentity()).toBe(before);
    });

    it('keeps the incoming saved root active even when the outgoing branch names a colliding slot', async () => {
        const { change, clone } = await import('@automerge/automerge');
        await whenBranchStateSettled();
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.tracks = { tracks: [{ id: 'main-track', clips: [] }] };
        });
        const main = automergeRepository.getDoc<Record<string, unknown>>('root');
        if (!main) {
            throw new Error('Expected root document');
        }
        const branch = change(clone(main), (draft) => {
            draft.tracks = { tracks: [{ id: 'branch-track', clips: [{ audioBufferId: 'branch-pcm' }] }] };
        });
        automergeRepository.insertDoc('branch_other', branch);
        const bytes = encodeSdawFile(automergeRepository.saveAll());
        const incomingHeads = getHeads(main);
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId: '00000000-0000-4000-8000-000000000002' };
            root.outgoing = true;
        });
        branchStore.set({
            activeBranchId: 'other',
            branches: [
                ...createDefaultBranchStoreState().branches,
                {
                    branchId: 'other',
                    name: 'Other',
                    rootDocId: 'branch_other',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        });

        const prepared = await prepareExternalProjectDocument(bytes, projectId);
        expect(prepared.rootMediaSlots.tracks).toMatchObject({
            tracks: [{ clips: [] }],
        });
        expect(await prepared.commit({ isQuietAtSwitch: () => true })).toMatchObject({ status: 'replaced' });
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.tracks).toMatchObject({
            tracks: [{ clips: [] }],
        });
        expect(getHeads(automergeRepository.getDoc<Record<string, unknown>>('root')!)).toEqual(incomingHeads);
    });

    it('mints a fresh replacement epoch and rejects a concurrent outgoing save with CrdtPersistenceReplacementConflict instead of merging', async () => {
        const outgoingId = '00000000-0000-4000-8000-000000000002';
        await compactProject();
        const concurrentOutgoingBundle = automergeRepository.saveAll();

        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.incomingOnly = 'directory-song';
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        // Seed durable outgoing project under a known outgoing epoch.
        await saveAllToIdb(concurrentOutgoingBundle, {
            nextEpoch: 'epoch-outgoing-clean',
            nextRootLineage: 'main',
        });
        const baselineSnapshot = await loadPersistenceSnapshotFromIdb();
        if (!baselineSnapshot) {
            throw new Error('Expected baseline outgoing snapshot');
        }
        await automergeRepository.loadAll({ bundle: concurrentOutgoingBundle });
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.projectMeta).toEqual({
            projectId: outgoingId,
        });

        const preparedFresh = await prepareExternalProjectDocument(incomingBytes, projectId);
        const committed = await preparedFresh.commit({ isQuietAtSwitch: () => true });
        expect(committed.status).toBe('replaced');

        // Another tab concurrently saves an edit to the outgoing project under the outgoing epoch.
        const otherTabDoc = new Map(concurrentOutgoingBundle);
        const { change, load, save } = await import('@automerge/automerge');
        const mutatedOutgoing = change(load<Record<string, unknown>>(otherTabDoc.get('root')!), (draft) => {
            draft.remoteOutgoingEdit = 'from-other-tab';
        });
        otherTabDoc.set('root', save(mutatedOutgoing));
        const concurrentSave = await saveAllToIdb(otherTabDoc, {
            expectedAuthority: baselineSnapshot.authority,
        });
        expect(concurrentSave.status).toBe('committed');

        await expect(compactProject()).rejects.toMatchObject({
            _tag: 'CrdtPersistenceReplacementConflict',
            expected: baselineSnapshot.authority,
            actual: concurrentSave.status === 'committed' ? concurrentSave.authority : undefined,
        });
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.remoteOutgoingEdit).toBeUndefined();
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')?.incomingOnly).toBe('directory-song');
    });

    it('commits a fresh replacement epoch to storage when no concurrent outgoing save intervenes', async () => {
        await compactProject();
        const beforeSnapshot = await loadPersistenceSnapshotFromIdb();
        if (!beforeSnapshot) {
            throw new Error('Expected durable outgoing snapshot');
        }

        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.incomingOnly = 'fresh-epoch-song';
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);
        const result = await prepared.commit({ isQuietAtSwitch: () => true });
        if (result.status !== 'replaced') {
            throw new Error(`Expected replaced status, got ${result.status}`);
        }
        await compactProject();
        await expect(result.finalize()).resolves.toBe('finalized');

        const afterSnapshot = await loadPersistenceSnapshotFromIdb();
        expect(afterSnapshot?.authority.epoch).toBeTruthy();
        expect(afterSnapshot?.authority.epoch).not.toBe(beforeSnapshot.authority.epoch);
    });

    it('resets branchStore and durable branch metadata to Main when committing an external directory project', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();
        const outgoingBranches = {
            activeBranchId: 'other',
            branches: [
                ...createDefaultBranchStoreState().branches,
                {
                    branchId: 'other',
                    name: 'Outgoing Branch',
                    rootDocId: 'branch_other',
                    sourceBranchId: 'main',
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        };
        const committed = await branchStateAuthority.commit({
            expectedRevision: branchStateAuthority.captureRevision(),
            next: outgoingBranches,
        });
        expect(committed.status).toBe('committed');
        expect(branchStore.value?.activeBranchId).toBe('other');

        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.incomingOnly = true;
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);
        const result = await prepared.commit({ isQuietAtSwitch: () => true });
        if (result.status !== 'replaced') {
            throw new Error(`Expected replaced status, got ${result.status}`);
        }
        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(branchStore.value?.branches.map((branch) => branch.branchId)).toEqual(['main']);

        await compactProject();
        await expect(result.finalize()).resolves.toBe('finalized');
        const envelope = branchStateEnvelopeStorage.read();
        expect(envelope?.reset).toBeNull();
        expect(envelope?.current.activeBranchId).toBe('main');
        expect(envelope?.current.branches.map((branch) => branch.branchId)).toEqual(['main']);
    });

    it('withdraws the durable branch reset marker when flushAutomergeStorageWrites throws before installing the incoming bundle', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();
        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.incomingOnly = true;
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);

        vi.stubGlobal('requestAnimationFrame', () => 1);
        vi.stubGlobal('cancelAnimationFrame', () => undefined);
        configureAutomergeStoragePort({
            getDoc: () => undefined,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: () => {
                throw new Error('outgoing flush failed');
            },
        });
        const pendingStorage = createAutomergeStorage<{ dirty: boolean }>('root', 'flushFailureSlot');
        pendingStorage.set({ dirty: true });

        try {
            await expect(prepared.commit({ isQuietAtSwitch: () => true })).rejects.toThrow('outgoing flush failed');
            expect(branchStateEnvelopeStorage.read()?.reset).toBeNull();

            // Outgoing branch state remains writable because the marker was withdrawn.
            const nextBranch = {
                ...createDefaultBranchStoreState(),
                branches: [
                    ...createDefaultBranchStoreState().branches,
                    {
                        branchId: 'after-flush-failure',
                        name: 'After Flush Failure',
                        rootDocId: 'branch_after-flush-failure',
                        sourceBranchId: 'main',
                        createdAt: 2,
                        createdFromHeads: [],
                        note: '',
                    },
                ],
            };
            const branchCommit = await branchStateAuthority.commit({
                expectedRevision: branchStateAuthority.captureRevision(),
                next: nextBranch,
            });
            expect(branchCommit.status).toBe('committed');
        } finally {
            configureAutomergeStoragePort(null);
            flushAutomergeStorageWrites();
        }
    });

    it('returns authority-unavailable without replacing the document when reading durable persistence authority fails', async () => {
        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const before = captureProjectRootIdentity();
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);

        const database = await openDatabase();
        if (!database) {
            throw new Error('Expected open IndexedDB instance');
        }
        vi.spyOn(database, 'transaction').mockImplementationOnce(() => {
            throw new Error('indexedDB transaction unavailable');
        });

        await expect(prepared.commit({ isQuietAtSwitch: () => true })).resolves.toEqual({
            status: 'refused',
            reason: 'authority-unavailable',
        });
        expect(captureProjectRootIdentity()).toBe(before);
    });

    it('propagates branchStateAuthority.beginReset refusals before installing the incoming bundle', async () => {
        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const before = captureProjectRootIdentity();
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);

        vi.stubGlobal('navigator', { ...navigator, locks: undefined });

        await expect(prepared.commit({ isQuietAtSwitch: () => true })).resolves.toEqual({
            status: 'refused',
            reason: 'lock-unavailable',
        });
        expect(captureProjectRootIdentity()).toBe(before);
    });

    it('withdraws the durable reset marker and returns transport-active when quiescence drops during beginReset', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();
        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const before = captureProjectRootIdentity();
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);

        let checks = 0;
        const result = await prepared.commit({
            isQuietAtSwitch: () => {
                checks += 1;
                return checks === 1;
            },
        });

        expect(result).toEqual({ status: 'transport-active' });
        expect(checks).toBe(2);
        expect(branchStateEnvelopeStorage.read()?.reset).toBeNull();
        expect(captureProjectRootIdentity()).toBe(before);
    });

    it('keeps the outgoing non-Main branch live during async decode and after a write-failed reset withdrawal', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();
        const outgoingBranches = {
            activeBranchId: 'other',
            branches: [
                ...createDefaultBranchStoreState().branches,
                {
                    branchId: 'other',
                    name: 'Outgoing Branch',
                    rootDocId: 'branch_other',
                    sourceBranchId: 'main',
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        };
        const seeded = await branchStateAuthority.commit({
            expectedRevision: branchStateAuthority.captureRevision(),
            next: outgoingBranches,
        });
        expect(seeded.status).toBe('committed');
        expect(branchStore.value?.activeBranchId).toBe('other');

        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);

        const realPrepareLoad = automergeRepository.prepareLoad.bind(automergeRepository);
        const decodeStarted = Promise.withResolvers<void>();
        const releaseDecode = Promise.withResolvers<void>();
        vi.spyOn(automergeRepository, 'prepareLoad').mockImplementationOnce(async (input) => {
            const decoded = await realPrepareLoad(input);
            decodeStarted.resolve();
            await releaseDecode.promise;
            return decoded;
        });

        let checks = 0;
        const commitPromise = prepared.commit({
            isQuietAtSwitch: () => {
                checks += 1;
                return checks === 1;
            },
        });
        await decodeStarted.promise;

        // Mid-decode: no durable reset marker exists yet, so hydration and commits keep the outgoing branch live.
        expect(branchStateAuthority.hydrateFromDurableState()).toBe('hydrated');
        expect(branchStore.value?.activeBranchId).toBe('other');
        const midDecodeCommit = await branchStateAuthority.commit({
            expectedRevision: branchStateAuthority.captureRevision(),
            next: {
                ...outgoingBranches,
                branches: [
                    ...outgoingBranches.branches,
                    {
                        branchId: 'mid-decode',
                        name: 'Mid Decode',
                        rootDocId: 'branch_mid-decode',
                        sourceBranchId: 'other',
                        createdAt: 2,
                        createdFromHeads: [],
                        note: '',
                    },
                ],
            },
        });
        expect(midDecodeCommit.status).toBe('committed');
        expect(branchStore.value?.activeBranchId).toBe('other');

        // Allow `beginReset` to write its marker, then fail `abortReset`'s write so the marker stays durable.
        const originalSetItem = Storage.prototype.setItem;
        let writesAfterDecode = 0;
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            writesAfterDecode += 1;
            if (writesAfterDecode >= 2) {
                throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            originalSetItem.call(this, key, value);
        });
        const warnSpy = vi.spyOn(logger, 'warn');

        releaseDecode.resolve();
        await expect(commitPromise).resolves.toEqual({ status: 'transport-active' });

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('write-failed'));
        expect(branchStateAuthority.hydrateFromDurableState()).toBe('hydrated');
        expect(branchStore.value?.activeBranchId).toBe('other');
    });

    it('keeps the durable reset marker and rethrows without double-reporting when onAuthorityReplaced throws after install', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();
        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);

        const onAuthorityReplaced = vi.fn(() => {
            throw new Error('post-install hook failed');
        });
        await expect(prepared.commit({ onAuthorityReplaced, isQuietAtSwitch: () => true })).rejects.toThrow(
            'post-install hook failed'
        );

        expect(onAuthorityReplaced).toHaveBeenCalledOnce();
        expect(branchStateEnvelopeStorage.read()?.reset).not.toBeNull();
    });

    it('logs a warning when withdrawing a begun reset marker cannot write to storage', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();
        automergeRepository.createProject('incoming-directory');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        automergeRepository.createProject('outgoing');
        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);
        const abortSpy = vi.spyOn(branchStateAuthority, 'abortReset').mockResolvedValueOnce('write-failed');
        const warnSpy = vi.spyOn(logger, 'warn');

        let checks = 0;
        await expect(
            prepared.commit({
                isQuietAtSwitch: () => {
                    checks += 1;
                    return checks === 1;
                },
            })
        ).resolves.toEqual({
            status: 'transport-active',
        });
        expect(abortSpy).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('write-failed'));
    });

    it('rejects a root document with a newer version even when projectMeta is absent or changed', async () => {
        const futureDoc = change(init<Record<string, unknown>>(), (draft) => {
            draft.version = 4;
            draft.futureMeta = { changed: true };
        });
        const bytes = encodeSdawFile(new Map([[DOC_PREFIX_ROOT, save(futureDoc)]]));
        const before = captureProjectRootIdentity();

        let thrown: unknown;
        try {
            await prepareExternalProjectDocument(bytes, projectId, { maxSupportedDocumentVersion: 3 });
        } catch (error) {
            thrown = error;
        }

        expect(isNewerDocumentVersionError(thrown)).toBe(true);
        expect(captureProjectRootIdentity()).toBe(before);
    });

    it('throws SdawFormatError for invalid root.version values', async () => {
        for (const badVersion of [0, 'bad']) {
            const badDoc = change(init<Record<string, unknown>>(), (draft) => {
                draft.version = badVersion;
                draft.projectMeta = { projectId };
            });
            const bytes = encodeSdawFile(new Map([[DOC_PREFIX_ROOT, save(badDoc)]]));

            let thrown: unknown;
            try {
                await prepareExternalProjectDocument(bytes, projectId, { maxSupportedDocumentVersion: 3 });
            } catch (error) {
                thrown = error;
            }

            expect(thrown).toMatchObject({ _tag: 'SdawFormat' });
            expect(isNewerDocumentVersionError(thrown)).toBe(false);
        }
    });

    it('accepts supported and absent root.version values when maxSupportedDocumentVersion is set', async () => {
        for (const version of [3, undefined]) {
            const doc = change(init<Record<string, unknown>>(), (draft) => {
                if (version !== undefined) {
                    draft.version = version;
                }
                draft.projectMeta = { projectId };
            });
            const bytes = encodeSdawFile(new Map([[DOC_PREFIX_ROOT, save(doc)]]));
            const prepared = await prepareExternalProjectDocument(bytes, projectId, {
                maxSupportedDocumentVersion: 3,
            });
            expect(prepared.commit).toEqual(expect.any(Function));
        }
    });

    it('preserves same-project fork list and active branch without branchState and keeps branch_main untouched on subsequent forks', async () => {
        configureRealBranchingPorts();
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
            root.mainMarker = 'original-main';
        });
        await compactProject();

        const dubId = await forkProjectBranch('Dub');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.dubMarker = 'dub-edit';
        });
        await compactProject();

        const folderBytes = encodeSdawFile(automergeRepository.saveAll());
        const prepared = await prepareExternalProjectDocument(folderBytes, projectId);
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        if (committed.status !== 'replaced') {
            throw new Error(`Expected replaced status, got ${committed.status}`);
        }

        expect(branchStore.value?.activeBranchId).toBe(dubId);
        expect(branchStore.value?.branches.map((branch) => [branch.branchId, branch.name])).toEqual([
            ['main', 'Main'],
            [dubId, 'Dub'],
        ]);
        expect(branchStateEnvelopeStorage.read()?.reset?.target.rootLineage).toBe(dubId);

        await compactProject();
        await expect(committed.finalize()).resolves.toBe('finalized');

        const snapshotAfterFinalize = await loadPersistenceSnapshotFromIdb();
        expect(snapshotAfterFinalize?.authority.rootLineage).toBe(dubId);
        const envelopeAfterFinalize = branchStateEnvelopeStorage.read();
        expect(envelopeAfterFinalize?.reset).toBeNull();
        expect(envelopeAfterFinalize?.current.activeBranchId).toBe(dubId);
        expect(envelopeAfterFinalize?.current.branches.map((branch) => [branch.branchId, branch.name])).toEqual([
            ['main', 'Main'],
            [dubId, 'Dub'],
        ]);

        const tripletId = await forkProjectBranch('Triplet');
        expect(branchStore.value?.activeBranchId).toBe(tripletId);
        expect(automergeRepository.getDoc<Record<string, unknown>>('branch_main')?.mainMarker).toBe('original-main');
        expect(automergeRepository.getDoc<Record<string, unknown>>('branch_main')?.dubMarker).toBeUndefined();
    });

    it('does not inherit the outgoing branch list when loading a different projectId', async () => {
        configureRealBranchingPorts();
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        await compactProject();
        const outgoingBranchId = await forkProjectBranch('Outgoing Dub');
        expect(branchStore.value?.activeBranchId).toBe(outgoingBranchId);

        automergeRepository.createProject('incoming-different-project');
        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        const incomingBytes = encodeSdawFile(automergeRepository.saveAll());

        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId);
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        expect(committed.status).toBe('replaced');
        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(branchStore.value?.branches.map((branch) => branch.branchId)).toEqual(['main']);
    });

    it('drops stored branches missing from a same-project bundle and falls back activeBranchId to Main when the active fork doc is missing', async () => {
        configureRealBranchingPorts();
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        await compactProject();

        const keptId = await forkProjectBranch('Kept');
        await switchBranch('main');
        await compactProject();
        const olderFolderBytes = encodeSdawFile(automergeRepository.saveAll());

        const missingActiveId = await forkProjectBranch('Missing Active');
        expect(branchStore.value?.activeBranchId).toBe(missingActiveId);

        const prepared = await prepareExternalProjectDocument(olderFolderBytes, projectId);
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        expect(committed.status).toBe('replaced');

        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(branchStore.value?.branches.map((branch) => [branch.branchId, branch.name])).toEqual([
            ['main', 'Main'],
            [keptId, 'Kept'],
        ]);
    });

    it('restores folder branch names and active branch from options.branchState across projects and rejects invalid branchState', async () => {
        configureRealBranchingPorts();
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        await compactProject();
        await forkProjectBranch('Outgoing Branch');

        const incomingMain = change(init<Record<string, unknown>>(), (draft) => {
            draft.projectMeta = { projectId };
            draft.branchName = 'main';
        });
        const incomingDub = change(clone(incomingMain), (draft) => {
            draft.branchName = 'dub';
        });
        const incomingBytes = encodeSdawFile(
            new Map([
                [DOC_PREFIX_ROOT, save(incomingDub)],
                ['branch_main', save(incomingMain)],
                ['branch_dub', save(incomingDub)],
            ])
        );

        const beforeInvalid = captureProjectRootIdentity();
        await expect(
            prepareExternalProjectDocument(incomingBytes, projectId, { branchState: 'not-a-branch-list' })
        ).rejects.toThrow('Project directory branch list is invalid');
        await expect(
            prepareExternalProjectDocument(incomingBytes, projectId, { branchState: null })
        ).rejects.toThrow('Project directory branch list is invalid');
        expect(captureProjectRootIdentity()).toBe(beforeInvalid);

        const folderBranchState = {
            activeBranchId: 'dub',
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'branch_main',
                    sourceBranchId: null,
                    createdAt: 10,
                    createdFromHeads: [],
                    note: '',
                },
                {
                    branchId: 'dub',
                    name: 'Folder Dub',
                    rootDocId: 'branch_dub',
                    sourceBranchId: 'main',
                    createdAt: 20,
                    createdFromHeads: [],
                    note: 'from folder',
                },
            ],
        };

        const prepared = await prepareExternalProjectDocument(incomingBytes, projectId, {
            branchState: folderBranchState,
        });
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        if (committed.status !== 'replaced') {
            throw new Error(`Expected replaced status, got ${committed.status}`);
        }

        expect(branchStore.value?.activeBranchId).toBe('dub');
        expect(branchStore.value?.branches.map((branch) => [branch.branchId, branch.name])).toEqual([
            ['main', 'Main'],
            ['dub', 'Folder Dub'],
        ]);

        await compactProject();
        await expect(committed.finalize()).resolves.toBe('finalized');
        expect((await loadPersistenceSnapshotFromIdb())?.authority.rootLineage).toBe('dub');
        expect(branchStateEnvelopeStorage.read()?.current.activeBranchId).toBe('dub');
    });

    it('recovers unlisted branch_* docs as Recovered branch and Recovered branch 2 both without and alongside branchState', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        const rootDoc = change(init<Record<string, unknown>>(), (draft) => {
            draft.projectMeta = { projectId };
        });
        const alphaDoc = clone(rootDoc);
        const betaDoc = clone(rootDoc);

        const withoutStateBytes = encodeSdawFile(
            new Map([
                [DOC_PREFIX_ROOT, save(rootDoc)],
                ['branch_beta', save(betaDoc)],
                ['branch_alpha', save(alphaDoc)],
            ])
        );
        const preparedWithoutState = await prepareExternalProjectDocument(withoutStateBytes, projectId);
        expect(await preparedWithoutState.commit({ isQuietAtSwitch: () => true })).toMatchObject({
            status: 'replaced',
        });
        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(branchStore.value?.branches.map((branch) => [branch.branchId, branch.name, branch.rootDocId])).toEqual([
            ['main', 'Main', 'root'],
            ['alpha', 'Recovered branch', 'branch_alpha'],
            ['beta', 'Recovered branch 2', 'branch_beta'],
        ]);

        const withStateBytes = encodeSdawFile(
            new Map([
                [DOC_PREFIX_ROOT, save(alphaDoc)],
                ['branch_main', save(rootDoc)],
                ['branch_known', save(alphaDoc)],
                ['branch_unlisted2', save(betaDoc)],
                ['branch_unlisted1', save(betaDoc)],
            ])
        );
        const preparedWithState = await prepareExternalProjectDocument(withStateBytes, projectId, {
            branchState: {
                activeBranchId: 'known',
                branches: [
                    {
                        branchId: 'main',
                        name: 'Main',
                        rootDocId: 'branch_main',
                        sourceBranchId: null,
                        createdAt: 1,
                        createdFromHeads: [],
                        note: '',
                    },
                    {
                        branchId: 'known',
                        name: 'Known',
                        rootDocId: 'branch_known',
                        sourceBranchId: 'main',
                        createdAt: 2,
                        createdFromHeads: [],
                        note: '',
                    },
                ],
            },
        });
        expect(await preparedWithState.commit({ isQuietAtSwitch: () => true })).toMatchObject({
            status: 'replaced',
        });
        expect(branchStore.value?.activeBranchId).toBe('known');
        expect(branchStore.value?.branches.map((branch) => [branch.branchId, branch.name, branch.rootDocId])).toEqual([
            ['main', 'Main', 'branch_main'],
            ['known', 'Known', 'branch_known'],
            ['unlisted1', 'Recovered branch', 'branch_unlisted1'],
            ['unlisted2', 'Recovered branch 2', 'branch_unlisted2'],
        ]);
    });

    it('rejects corrupt object branchState inputs and normalizes non-active Main rootDocId', async () => {
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        const mainDoc = change(init<Record<string, unknown>>(), (draft) => {
            draft.projectMeta = { projectId };
            draft.branch = 'main';
        });
        const dubDoc = change(clone(mainDoc), (draft) => {
            draft.branch = 'dub';
        });
        const validMainEntry = {
            branchId: 'main',
            name: 'Main',
            rootDocId: 'branch_main',
            sourceBranchId: null,
            createdAt: 1,
            createdFromHeads: [],
            note: '',
        };
        const validDubEntry = {
            branchId: 'dub',
            name: 'Dub',
            rootDocId: 'branch_dub',
            sourceBranchId: 'main',
            createdAt: 2,
            createdFromHeads: [],
            note: '',
        };

        const fullBundleBytes = encodeSdawFile(
            new Map([
                [DOC_PREFIX_ROOT, save(dubDoc)],
                ['branch_main', save(mainDoc)],
                ['branch_dub', save(dubDoc)],
            ])
        );
        const missingMainDocBytes = encodeSdawFile(
            new Map([
                [DOC_PREFIX_ROOT, save(dubDoc)],
                ['branch_dub', save(dubDoc)],
            ])
        );

        const before = captureProjectRootIdentity();
        for (const invalidBranchState of [
            {},
            { branches: [] },
            { branches: [validMainEntry, validDubEntry], activeBranchId: 'missing' },
            {
                branches: [validMainEntry, { ...validDubEntry, rootDocId: 'branch_main' }],
                activeBranchId: 'dub',
            },
        ]) {
            await expect(
                prepareExternalProjectDocument(fullBundleBytes, projectId, { branchState: invalidBranchState })
            ).rejects.toThrow('Project directory branch list is invalid');
        }
        await expect(
            prepareExternalProjectDocument(missingMainDocBytes, projectId, {
                branchState: { branches: [validMainEntry, validDubEntry], activeBranchId: 'dub' },
            })
        ).rejects.toThrow('Project directory branch list is invalid');
        expect(captureProjectRootIdentity()).toBe(before);

        const preparedNormalized = await prepareExternalProjectDocument(fullBundleBytes, projectId, {
            branchState: {
                activeBranchId: 'dub',
                branches: [{ ...validMainEntry, rootDocId: DOC_PREFIX_ROOT }, validDubEntry],
            },
        });
        expect(await preparedNormalized.commit({ isQuietAtSwitch: () => true })).toMatchObject({
            status: 'replaced',
        });
        expect(branchStore.value?.activeBranchId).toBe('dub');
        expect(branchStore.value?.branches.find((branch) => branch.branchId === 'main')?.rootDocId).toBe(
            'branch_main'
        );
    });

    it('ignores same-project stored branchState when its activeBranchId disagrees with IDB rootLineage', async () => {
        configureRealBranchingPorts();
        await whenBranchStateSettled();
        branchStateAuthority.hydrateFromDurableState();

        automergeRepository.changeDoc('root', (root: Record<string, unknown>) => {
            root.projectMeta = { projectId };
        });
        await compactProject();

        const dubId = await forkProjectBranch('Dub');
        await switchBranch('main');
        await compactProject();
        const folderBytes = encodeSdawFile(automergeRepository.saveAll());

        // Simulate an uncommitted cross-tab localStorage switch that moved activeBranchId
        // without persisting the new root lineage to IndexedDB.
        const storedBefore = branchStateAuthority.readStoredState();
        if (!storedBefore) {
            throw new Error('Expected stored branch state');
        }
        const localSwitch = await branchStateAuthority.commit({
            expectedRevision: branchStateAuthority.captureRevision(),
            next: { ...storedBefore, activeBranchId: dubId },
        });
        expect(localSwitch.status).toBe('committed');

        const prepared = await prepareExternalProjectDocument(folderBytes, projectId);
        const committed = await prepared.commit({ isQuietAtSwitch: () => true });
        if (committed.status !== 'replaced') {
            throw new Error(`Expected replaced status, got ${committed.status}`);
        }

        expect(branchStore.value?.activeBranchId).toBe('main');
        expect(branchStore.value?.branches.map((branch) => [branch.branchId, branch.name])).toEqual([
            ['main', 'Main'],
            [dubId, 'Recovered branch'],
        ]);
        expect(branchStateEnvelopeStorage.read()?.reset?.target.rootLineage).toBe('main');
    });
});
