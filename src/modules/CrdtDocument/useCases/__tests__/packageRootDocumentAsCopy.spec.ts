import { change, from, load, save } from '@automerge/automerge';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStore, createDefaultBranchStoreState } from '../../stores/branchStore';
import { beginPersistenceReplacement } from '../beginPersistenceReplacement';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { packageRootDocumentAsCopy } from '../packageRootDocumentAsCopy';
import { prepareExternalProjectDocument } from '../prepareExternalProjectDocument';
import { decodeSdawFile } from '../sdawFileFormat/decodeSdawFile';

class UnavailableWorker {
    constructor() {
        throw new Error('Worker unavailable in focused document test');
    }
}

const OLD_PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const NEW_PROJECT_ID = '00000000-0000-4000-8000-000000000099';

function createBackupRootBytes(): Uint8Array {
    const base = from<Record<string, unknown>>({
        projectMeta: {
            projectId: OLD_PROJECT_ID,
            name: 'Night Shift',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_060_000,
            keyRoot: 7,
            scaleName: 'dorian',
            tuning: { name: '19-TET', frequencies: [440] },
            productionBrief: { version: 1, createdAt: 1_700_000_000_000, notes: 'Warm mix' },
        },
        tracks: {
            tracks: [{ id: 'track-1', name: 'Bass', clips: [{ id: 'clip-1', audioBufferId: 'buf-1' }] }],
        },
    });
    const edited = change(base, (draft) => {
        draft.tempo = 124;
    });
    return save(edited);
}

describe('packageRootDocumentAsCopy', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('Worker', UnavailableWorker);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        automergeRepository.reset();
        beginPersistenceReplacement({ epoch: crypto.randomUUID(), old: null });
        branchStore.set(createDefaultBranchStoreState());
        automergeRepository.createProject('outgoing');
    });

    afterEach(() => {
        vi.restoreAllMocks();
        automergeRepository.reset();
        beginPersistenceReplacement({ epoch: crypto.randomUUID(), old: null });
        branchStore.set(createDefaultBranchStoreState());
        localStorage.clear();
        vi.unstubAllGlobals();
    });

    it('rewrites identity fields while preserving existing projectMeta fields and root slots', () => {
        const bytes = createBackupRootBytes();

        const { projectMeta, sdaw } = packageRootDocumentAsCopy(bytes, {
            projectId: NEW_PROJECT_ID,
            name: 'Night Shift (Backup)',
            createdAt: 1_700_000_120_000,
            updatedAt: 1_700_000_120_000,
        });

        expect(projectMeta).toMatchObject({
            projectId: NEW_PROJECT_ID,
            name: 'Night Shift (Backup)',
            createdAt: 1_700_000_120_000,
            updatedAt: 1_700_000_120_000,
            keyRoot: 7,
            scaleName: 'dorian',
            tuning: { name: '19-TET', frequencies: [440] },
            productionBrief: { version: 1, createdAt: 1_700_000_000_000, notes: 'Warm mix' },
        });

        const bundle = decodeSdawFile(sdaw);
        const rootBytes = bundle.get(DOC_PREFIX_ROOT);
        expect(rootBytes).toBeInstanceOf(Uint8Array);
        const reopened = load<Record<string, unknown>>(rootBytes!);
        expect(reopened.projectMeta).toMatchObject({
            projectId: NEW_PROJECT_ID,
            name: 'Night Shift (Backup)',
            keyRoot: 7,
            scaleName: 'dorian',
        });
        expect(reopened.tracks).toEqual({
            tracks: [{ id: 'track-1', name: 'Bass', clips: [{ id: 'clip-1', audioBufferId: 'buf-1' }] }],
        });
        expect(reopened.tempo).toBe(124);
    });

    it('accepts prepareExternalProjectDocument with the new projectId and rejects the old projectId', async () => {
        const { sdaw } = packageRootDocumentAsCopy(createBackupRootBytes(), {
            projectId: NEW_PROJECT_ID,
            name: 'Night Shift (Backup)',
            createdAt: 1_700_000_120_000,
            updatedAt: 1_700_000_120_000,
        });

        await expect(prepareExternalProjectDocument(sdaw, OLD_PROJECT_ID)).rejects.toThrow('identity differs');
        const prepared = await prepareExternalProjectDocument(sdaw, NEW_PROJECT_ID);
        expect(prepared.rootMediaSlots.tracks).toEqual({
            tracks: [{ id: 'track-1', name: 'Bass', clips: [{ id: 'clip-1', audioBufferId: 'buf-1' }] }],
        });
    });

    it('throws on invalid or empty bytes', () => {
        const identity = {
            projectId: NEW_PROJECT_ID,
            name: 'Corrupt Copy',
            createdAt: 1_700_000_120_000,
            updatedAt: 1_700_000_120_000,
        };

        expect(() => packageRootDocumentAsCopy(new Uint8Array([]), identity)).toThrow();
        expect(() => packageRootDocumentAsCopy(new Uint8Array([1, 2, 3, 4]), identity)).toThrow();
    });
});
