import { change, init, load, save, saveIncremental } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStore, MAIN_BRANCH_ID } from '../../stores/branchStore';
import { loadCrdtProject } from '../loadCrdtProject';

const mocks = vi.hoisted(() => ({
    loadPersistenceSnapshotFromIdb: vi.fn(),
    saveAllToIdb: vi.fn(),
}));

vi.mock('../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb', () => ({
    loadPersistenceSnapshotFromIdb: mocks.loadPersistenceSnapshotFromIdb,
}));
vi.mock('../../repositories/crdtPersistence/saveAllToIdb', () => ({
    saveAllToIdb: mocks.saveAllToIdb,
}));
vi.mock('#/modules/Command/useCases', () => ({ resetActionReplayAuthority: vi.fn(), executeUserAppAction: vi.fn() }));

vi.stubGlobal(
    'Worker',
    vi.fn(() => {
        throw new Error('no worker in test');
    })
);

type PersistedRootDocument = {
    project: string;
    actionHistory?: {
        entries: Array<{
            id: string;
            label: string;
            actionKind: string;
            source: 'manual';
            timestamp: number;
            reverted: boolean;
            action?: { type: string };
            inverseAction?: { type: string };
        }>;
    };
};

function authority(revision: number) {
    // The lineage agrees with the branch list, so no case here disputes the root's owner.
    return { epoch: 'epoch', revision, rootLineage: MAIN_BRANCH_ID };
}

function create_persisted_bundle({ legacy = false, project = 'B' } = {}): Map<string, Uint8Array> {
    let document = init<PersistedRootDocument>();
    document = change(document, (draft) => {
        draft.project = project;
        draft.actionHistory = {
            entries: [
                {
                    id: 'entry',
                    label: 'Set tempo',
                    actionKind: 'setTempo',
                    source: 'manual',
                    timestamp: 1,
                    reverted: false,
                    ...(legacy
                        ? {
                              action: { type: 'setTempo' },
                              inverseAction: { type: 'setTempo' },
                          }
                        : {}),
                },
            ],
        };
    });
    return new Map([['root', save(document)]]);
}

function create_incremental_bundle(): Map<string, Uint8Array> {
    let document = init<PersistedRootDocument>();
    document = change(document, (draft) => {
        draft.project = 'B';
        draft.actionHistory = { entries: [] };
    });
    const base = save(document);
    document = change(document, (draft) => {
        draft.project = 'C';
    });
    return new Map([
        ['root', base],
        ['root:incremental:1-0', saveIncremental(document)],
    ]);
}

function load_saved_root(bundle: Map<string, Uint8Array>): PersistedRootDocument {
    const root = bundle.get('root');
    if (!root) {
        throw new Error('expected the sanitized persistence bundle to contain root');
    }
    return load<PersistedRootDocument>(root);
}

function expect_sanitized_root(root: PersistedRootDocument | undefined, project: string): void {
    expect(root?.project).toBe(project);
    expect(root?.actionHistory?.entries[0]).toEqual({
        id: 'entry',
        label: 'Set tempo',
        actionKind: 'setTempo',
        source: 'manual',
        timestamp: 1,
        reverted: false,
    });
}

function expect_sanitized_saved_root(bundle: Map<string, Uint8Array>, project: string): void {
    expect_sanitized_root(load_saved_root(bundle), project);
}

function expect_sanitized_installed_root(project: string): void {
    expect_sanitized_root(automergeRepository.getDoc<PersistedRootDocument>('root'), project);
}

describe('loadCrdtProject persisted action-history sanitization', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        automergeRepository.reset();
        branchStore.set({
            branches: [
                {
                    branchId: MAIN_BRANCH_ID,
                    name: 'Main',
                    rootDocId: 'root',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
            ],
            activeBranchId: MAIN_BRANCH_ID,
        });
    });

    afterEach(() => {
        automergeRepository.reset();
    });

    it('should load an already sanitized bundle without advancing persistence authority', async () => {
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: authority(4),
            bundle: create_persisted_bundle(),
        });

        await expect(loadCrdtProject()).resolves.toBe(true);

        expect(mocks.saveAllToIdb).not.toHaveBeenCalled();
        expect(automergeRepository.getDoc<PersistedRootDocument>('root')?.project).toBe('B');
    });

    it('should preserve valid incremental persistence without rewriting it', async () => {
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: authority(4),
            bundle: create_incremental_bundle(),
        });

        await expect(loadCrdtProject()).resolves.toBe(true);

        expect(mocks.saveAllToIdb).not.toHaveBeenCalled();
        expect(automergeRepository.getDoc<PersistedRootDocument>('root')?.project).toBe('C');
    });

    it('should persist a sanitized bundle once when executable legacy fields exist', async () => {
        const expected_authority = authority(4);
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: expected_authority,
            bundle: create_persisted_bundle({ legacy: true }),
        });
        mocks.saveAllToIdb.mockResolvedValue({ status: 'committed', authority: authority(5) });

        await expect(loadCrdtProject()).resolves.toBe(true);

        expect(mocks.saveAllToIdb).toHaveBeenCalledTimes(1);
        const persisted_bundle = mocks.saveAllToIdb.mock.calls[0]?.[0] as Map<string, Uint8Array>;
        expect(mocks.saveAllToIdb.mock.calls[0]?.[1]).toEqual({ expectedAuthority: expected_authority });
        expect_sanitized_saved_root(persisted_bundle, 'B');
        expect_sanitized_installed_root('B');
    });

    it('preserves a sanitation-save refusal and the installed root document', async () => {
        let installed = init<PersistedRootDocument>();
        installed = change(installed, (draft) => {
            draft.project = 'Current';
            draft.actionHistory = { entries: [] };
        });
        automergeRepository.replaceDoc('root', installed);

        const failure = new Error('CRDT persistence is unavailable');
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: authority(4),
            bundle: create_persisted_bundle({ legacy: true, project: 'Incoming' }),
        });
        mocks.saveAllToIdb.mockRejectedValue(failure);

        await expect(loadCrdtProject()).rejects.toBe(failure);

        expect(automergeRepository.getDoc<PersistedRootDocument>('root')?.project).toBe('Current');
    });

    it('should sanitize the conflicting latest snapshot and retry the compare-and-swap', async () => {
        const first_authority = authority(4);
        const retry_authority = authority(5);
        const first_bundle = create_persisted_bundle({ legacy: true, project: 'B' });
        const latest_bundle = create_persisted_bundle({ legacy: true, project: 'C' });
        mocks.loadPersistenceSnapshotFromIdb.mockResolvedValue({
            authority: first_authority,
            bundle: first_bundle,
        });
        mocks.saveAllToIdb
            .mockResolvedValueOnce({
                status: 'conflict',
                authority: retry_authority,
                bundle: latest_bundle,
            })
            .mockResolvedValueOnce({ status: 'committed', authority: authority(6) });

        await expect(loadCrdtProject()).resolves.toBe(true);

        expect(mocks.saveAllToIdb).toHaveBeenCalledTimes(2);
        const first_saved_bundle = mocks.saveAllToIdb.mock.calls[0]?.[0] as Map<string, Uint8Array>;
        const retried_saved_bundle = mocks.saveAllToIdb.mock.calls[1]?.[0] as Map<string, Uint8Array>;
        expect(mocks.saveAllToIdb.mock.calls[0]?.[1]).toEqual({ expectedAuthority: first_authority });
        expect(mocks.saveAllToIdb.mock.calls[1]?.[1]).toEqual({ expectedAuthority: retry_authority });
        expect_sanitized_saved_root(first_saved_bundle, 'B');
        expect_sanitized_saved_root(retried_saved_bundle, 'C');
        expect_sanitized_installed_root('C');
        expect(automergeRepository.getDoc<PersistedRootDocument>('root')?.project).toBe('C');
    });
});
