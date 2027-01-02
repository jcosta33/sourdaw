import { vi } from 'vitest';

import { type LibraryRoot, type SampleRecord, toBpm } from '../../../models/LibraryTypes';
import { type LibraryState } from '../../../stores/libraryStore';

function createReadRequest<TResult>(result: TResult): {
    result: TResult;
    onsuccess?: () => void;
    onerror?: () => void;
} {
    const request: { result: TResult; onsuccess?: () => void; onerror?: () => void } = { result };
    queueMicrotask(() => request.onsuccess?.());
    return request;
}

type RestoreDbInput = {
    roots: LibraryRoot[];
    handles?: Array<{ id: string; handle: FileSystemDirectoryHandle }>;
    samples?: unknown[];
};

export function createRestoreDb({ roots, handles = [], samples = [] }: RestoreDbInput) {
    return {
        transaction: () => ({
            objectStore: (name: string) => ({
                getAll: () => {
                    if (name === 'roots') {
                        return createReadRequest(roots);
                    }
                    if (name === 'handles') {
                        return createReadRequest(handles);
                    }
                    if (name === 'samples') {
                        return createReadRequest(samples);
                    }
                    throw new Error(`Unexpected object store ${name}`);
                },
            }),
        }),
        close: vi.fn(),
    };
}

type PersistedHandle = { id: string; handle: FileSystemDirectoryHandle };
function clonePersistedRow<Row extends { id: string }>(row: Row): Row {
    return structuredClone(row);
}

function getPersistedRowId(key: IDBValidKey): string {
    if (typeof key === 'string') {
        return key;
    }
    throw new Error('Unexpected non-string persistence test key');
}

function createWritableStore<Row extends { id: string }>(initial: Row[] = []) {
    const rows = new Map(initial.map((row) => [row.id, clonePersistedRow(row)]));
    return {
        rows,
        put: (row: Row) => rows.set(row.id, clonePersistedRow(row)),
        delete: (key: IDBValidKey) => rows.delete(getPersistedRowId(key)),
        getAll: () => createReadRequest(Array.from(rows.values(), clonePersistedRow)),
        getAllKeys: () => createReadRequest([...rows.keys()]),
    };
}

type PersistenceDbInput = {
    roots?: Array<LibraryRoot | { id: string }>;
    handles?: Array<PersistedHandle | { id: string }>;
    samples?: Array<SampleRecord | ({ id: string } & Record<string, unknown>)>;
    abortWrites?: boolean;
};

export function createPersistenceDb({
    roots = [],
    handles = [],
    samples = [],
    abortWrites = false,
}: PersistenceDbInput = {}) {
    const stores = {
        roots: createWritableStore(roots),
        handles: createWritableStore(handles),
        samples: createWritableStore(samples),
    };
    let shouldAbortWrites = abortWrites;
    return {
        transaction: (_storeNames?: string | string[], mode?: IDBTransactionMode) => {
            let transactionStores = stores;
            if (mode === 'readwrite') {
                transactionStores = {
                    roots: createWritableStore([...stores.roots.rows.values()]),
                    handles: createWritableStore([...stores.handles.rows.values()]),
                    samples: createWritableStore([...stores.samples.rows.values()]),
                };
            }
            return {
                objectStore: (name: string) => {
                    if (name === 'roots') {
                        return transactionStores.roots;
                    }
                    if (name === 'handles') {
                        return transactionStores.handles;
                    }
                    if (name === 'samples') {
                        return transactionStores.samples;
                    }
                    throw new Error(`Unexpected object store ${name}`);
                },
                set oncomplete(cb: () => void) {
                    if (shouldAbortWrites && mode === 'readwrite') {
                        return;
                    }
                    setImmediate(() => {
                        if (mode === 'readwrite') {
                            for (const name of ['roots', 'handles', 'samples'] as const) {
                                stores[name].rows.clear();
                                for (const [id, row] of transactionStores[name].rows) {
                                    stores[name].rows.set(id, clonePersistedRow(row));
                                }
                            }
                        }
                        cb();
                    });
                },
                set onabort(cb: () => void) {
                    if (shouldAbortWrites && mode === 'readwrite') {
                        queueMicrotask(cb);
                    }
                },
            };
        },
        resumeWrites: () => {
            shouldAbortWrites = false;
        },
        close: vi.fn(),
        stores,
    };
}

export function createNativeRoot(overrides: Partial<LibraryRoot> = {}): LibraryRoot {
    return {
        id: 'root-1',
        name: 'Samples',
        provider: 'desktop',
        rootRef: '/Users/jose/Samples',
        connectedAt: 1,
        status: 'offline',
        fileCount: 0,
        settings: { recursive: true },
        ...overrides,
    };
}

export function createAnalyzedSample(overrides: Partial<SampleRecord> = {}): SampleRecord {
    return {
        id: 'sample-1',
        libraryRootId: 'root-1',
        relativePath: 'Loops/User.wav',
        displayName: 'User',
        ext: 'wav',
        folder: 'Loops',
        sync: { exists: true, status: 'analyzed' },
        format: {},
        analysis: { bpm: toBpm(128), descriptors: { centroid: 1234, rms: 0.25 } },
        tags: [],
        favorite: false,
        ...overrides,
    };
}

export function createLibraryState(overrides: Partial<LibraryState> = {}): LibraryState {
    return {
        roots: [],
        samples: [],
        folderTrees: {},
        activeRootId: null,
        currentFolder: null,
        searchQuery: '',
        tagFilter: null,
        favoritesOnly: false,
        sortField: 'name',
        sortDirection: 'asc',
        scanning: false,
        scanProgress: 0,
        ...overrides,
    };
}

