import { vi } from 'vitest';

type FakeRequest<Result> = {
    error: DOMException | null;
    onerror: (() => void) | null;
    onsuccess: (() => void) | null;
    result: Result;
};

type FakeIndexDefinition = {
    keyPath: string | string[];
    multiEntry: boolean;
};

type DatabaseState = {
    activeTransaction: FakeTransaction | null;
    pendingTransactions: FakeTransaction[];
    keyPathsByStore: Map<string, string | string[] | null>;
    stores: Map<string, Map<IDBValidKey, unknown>>;
    indexesByStore: Map<string, Map<string, FakeIndexDefinition>>;
    version: number;
};

type FakeUpgradeObjectStore = {
    createIndex: (indexName: string, keyPath: string | string[], options?: IDBIndexParameters) => unknown;
    indexNames: { contains: (indexName: string) => boolean };
    openCursor: () => FakeRequest<null>;
};

type InstallMultiDatabaseIndexedDbResult = {
    abortAudioWrites: () => void;
    allowAudioWrites: () => void;
    /** Resolves once an audio write has been rejected, at once when one already was. */
    audioWriteRejected: () => Promise<void>;
    /** Resolves once an audio write settlement is pending, at once when one already is. */
    audioWriteSettlementPending: () => Promise<void>;
    /** Every value a committed transaction stored under this key, oldest first. */
    committedWrites: (databaseName: string, storeName: string, key: IDBValidKey) => unknown[];
    get: (databaseName: string, storeName: string, key: IDBValidKey) => unknown;
    /** Resolves once a named-project write settlement is pending, at once when one already is. */
    namedProjectWriteSettlementPending: () => Promise<void>;
    pauseAudioWriteSettlements: () => void;
    pauseNamedProjectWriteSettlements: () => void;
    pendingAudioWriteSettlements: () => number;
    pendingNamedProjectWriteSettlements: () => number;
    releaseNextAudioWriteSettlement: () => void;
    releaseNextNamedProjectWriteSettlement: () => void;
    rejectedAudioWriteCount: () => number;
    resumeAudioWriteSettlements: () => void;
    resumeNamedProjectWriteSettlements: () => void;
    seed: (databaseName: string, storeName: string, key: IDBValidKey, value: unknown) => void;
};

function cloneValue<Value>(value: Value): Value {
    if (value === undefined) {
        return value;
    }
    const cloned = structuredClone(value);
    if (
        typeof value === 'object' &&
        value !== null &&
        'blob' in value &&
        value.blob instanceof Blob &&
        typeof cloned === 'object' &&
        cloned !== null
    ) {
        Reflect.set(cloned, 'blob', value.blob.slice(0, value.blob.size, value.blob.type));
    }
    return cloned;
}

function readKeyPath(value: unknown, keyPath: string | string[]): unknown {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    if (Array.isArray(keyPath)) {
        return keyPath.map((path) => readKeyPath(value, path));
    }
    let current: unknown = value;
    for (const part of keyPath.split('.')) {
        if (typeof current !== 'object' || current === null) {
            return undefined;
        }
        current = Reflect.get(current, part);
    }
    return current;
}

function storeKey(value: unknown, keyPath: string | string[] | null): IDBValidKey | undefined {
    if (keyPath === null) {
        return undefined;
    }
    const key = readKeyPath(value, keyPath);
    if (typeof key === 'string' || typeof key === 'number') {
        return key;
    }
    if (Array.isArray(key) && key.every((part) => typeof part === 'string' || typeof part === 'number')) {
        return key;
    }
    return undefined;
}

function indexMatches(definition: FakeIndexDefinition, value: unknown, key: IDBValidKey | undefined): boolean {
    const indexedKey = readKeyPath(value, definition.keyPath);
    if (key === undefined) {
        return indexedKey !== undefined;
    }
    if (definition.multiEntry && Array.isArray(indexedKey)) {
        return indexedKey.some((candidate) => candidate === key);
    }
    return indexedKey === key;
}

class FakeTransaction {
    error: DOMException | null = null;
    onabort: (() => void) | null = null;
    oncomplete: (() => void) | null = null;
    onerror: (() => void) | null = null;

    private aborted = false;
    private readonly operations: Array<() => void> = [];
    private nextOperationIndex = 0;
    private readonly stagedByStore = new Map<string, Map<IDBValidKey, unknown>>();

    constructor(
        private readonly databaseName: string,
        private readonly database: DatabaseState,
        private readonly scope: readonly string[],
        private readonly mode: IDBTransactionMode,
        private readonly shouldAbortAudioWrite: () => boolean,
        private readonly holdAudioWriteSettlement: (settle: () => void) => void,
        private readonly isAudioWriteSettlementPaused: () => boolean,
        private readonly holdNamedProjectWriteSettlement: (settle: () => void) => void,
        private readonly isNamedProjectWriteSettlementPaused: () => boolean,
        private readonly onRejectedAudioWrite: () => void,
        private readonly onCommittedWrite: (storeName: string, key: IDBValidKey, value: unknown) => void,
        private readonly onSettled: () => void
    ) {
        for (const storeName of scope) {
            this.stagedByStore.set(storeName, new Map());
        }
    }

    abort(): void {
        if (this.aborted) {
            return;
        }
        this.aborted = true;
        this.error = new DOMException('IndexedDB transaction aborted', 'AbortError');
    }

    enqueue(operation: () => void): void {
        this.operations.push(operation);
    }

    objectStore(storeName: string): FakeObjectStore {
        if (!this.scope.includes(storeName)) {
            throw new DOMException(`Object store ${storeName} is outside the transaction scope`, 'NotFoundError');
        }
        const committed = this.database.stores.get(storeName);
        const staged = this.stagedByStore.get(storeName);
        if (!committed || !staged) {
            throw new DOMException(`Object store ${storeName} does not exist`, 'NotFoundError');
        }
        return new FakeObjectStore(
            this,
            committed,
            staged,
            this.mode,
            this.database.keyPathsByStore.get(storeName) ?? null,
            this.database.indexesByStore.get(storeName) ?? new Map()
        );
    }

    start(): void {
        setTimeout(() => this.flushRequests(), 0);
    }

    private flushRequests(): void {
        if (this.aborted) {
            this.settleAbort();
            return;
        }
        while (this.nextOperationIndex < this.operations.length) {
            this.operations[this.nextOperationIndex++]!();
        }
        setTimeout(() => {
            if (this.nextOperationIndex < this.operations.length) {
                this.flushRequests();
                return;
            }
            const isAudioWrite =
                this.databaseName === 'sourdaw-audio' && this.mode === 'readwrite' && this.scope.includes('buffers');
            const isNamedProjectWrite =
                this.databaseName === 'sourdaw-projects' &&
                this.mode === 'readwrite' &&
                this.scope.includes('projects');
            const settle = (): void => {
                if (this.aborted || (isAudioWrite && this.shouldAbortAudioWrite())) {
                    if (isAudioWrite) {
                        this.onRejectedAudioWrite();
                    }
                    this.settleAbort();
                    return;
                }
                for (const [storeName, staged] of this.stagedByStore) {
                    const committed = this.database.stores.get(storeName)!;
                    for (const [key, value] of staged) {
                        if (value === deleted) {
                            committed.delete(key);
                        } else {
                            committed.set(key, cloneValue(value));
                            this.onCommittedWrite(storeName, key, cloneValue(value));
                        }
                    }
                }
                this.oncomplete?.();
                this.onSettled();
            };
            if (isAudioWrite && this.isAudioWriteSettlementPaused()) {
                this.holdAudioWriteSettlement(settle);
                return;
            }
            if (isNamedProjectWrite && this.isNamedProjectWriteSettlementPaused()) {
                this.holdNamedProjectWriteSettlement(settle);
                return;
            }
            settle();
        }, 0);
    }

    private settleAbort(): void {
        this.error ??= new DOMException('IndexedDB transaction aborted', 'AbortError');
        this.onabort?.();
        this.onSettled();
    }
}

const deleted = Symbol('deleted');

class FakeObjectStore {
    constructor(
        private readonly transaction: FakeTransaction,
        private readonly committed: Map<IDBValidKey, unknown>,
        private readonly staged: Map<IDBValidKey, unknown>,
        private readonly mode: IDBTransactionMode,
        private readonly keyPath: string | string[] | null,
        private readonly indexes: Map<string, FakeIndexDefinition>
    ) {}

    add(value: unknown, key?: IDBValidKey): FakeRequest<IDBValidKey> {
        return this.request(() => {
            const recordKey = key ?? storeKey(value, this.keyPath);
            if (recordKey === undefined) {
                throw new DOMException('No key could be extracted for the in-line key path', 'DataError');
            }
            if (this.currentValue(recordKey) !== undefined) {
                throw new DOMException('Key already exists', 'ConstraintError');
            }
            this.assertWritable();
            this.staged.set(recordKey, cloneValue(value));
            return recordKey;
        });
    }

    clear(): FakeRequest<undefined> {
        return this.request(() => {
            this.assertWritable();
            for (const key of this.committed.keys()) {
                this.staged.set(key, deleted);
            }
            return undefined;
        });
    }

    delete(key: IDBValidKey): FakeRequest<undefined> {
        return this.request(() => {
            this.assertWritable();
            this.staged.set(key, deleted);
            return undefined;
        });
    }

    get(key: IDBValidKey): FakeRequest<unknown> {
        return this.request(() => cloneValue(this.currentValue(key)));
    }

    getAll(): FakeRequest<unknown[]> {
        return this.request(() => Array.from(this.currentEntries().values(), cloneValue));
    }

    getAllKeys(): FakeRequest<IDBValidKey[]> {
        return this.request(() => [...this.currentEntries().keys()]);
    }

    index(indexName: string): { getAll: (key?: IDBValidKey) => FakeRequest<unknown[]> } {
        const definition = this.indexes.get(indexName);
        if (!definition) {
            throw new DOMException(`Index ${indexName} does not exist`, 'NotFoundError');
        }
        return {
            getAll: (key?: IDBValidKey) =>
                this.request(() =>
                    Array.from(this.currentEntries().values())
                        .filter((value) => indexMatches(definition, value, key))
                        .map((value) => cloneValue(value))
                ),
        };
    }

    put(value: unknown, key?: IDBValidKey): FakeRequest<IDBValidKey> {
        return this.request(() => {
            this.assertWritable();
            const recordKey = key ?? storeKey(value, this.keyPath);
            if (recordKey === undefined) {
                throw new DOMException('No key could be extracted for the in-line key path', 'DataError');
            }
            this.staged.set(recordKey, cloneValue(value));
            return recordKey;
        });
    }

    private assertWritable(): void {
        if (this.mode !== 'readwrite') {
            throw new DOMException('The transaction is readonly', 'ReadOnlyError');
        }
    }

    private currentEntries(): Map<IDBValidKey, unknown> {
        const entries = new Map(this.committed);
        for (const [key, value] of this.staged) {
            if (value === deleted) {
                entries.delete(key);
            } else {
                entries.set(key, value);
            }
        }
        return entries;
    }

    private currentValue(key: IDBValidKey): unknown {
        const staged = this.staged.get(key);
        if (staged === deleted) {
            return undefined;
        }
        return this.staged.has(key) ? staged : this.committed.get(key);
    }

    private request<Result>(operation: () => Result): FakeRequest<Result> {
        const request: FakeRequest<Result> = {
            error: null,
            onerror: null,
            onsuccess: null,
            result: undefined as Result,
        };
        this.transaction.enqueue(() => {
            try {
                request.result = operation();
                request.onsuccess?.();
            } catch (error) {
                request.error =
                    error instanceof DOMException
                        ? error
                        : new DOMException(error instanceof Error ? error.message : String(error), 'UnknownError');
                request.onerror?.();
                this.transaction.abort();
            }
        });
        return request;
    }
}

type SettlementWaiter = {
    resolve: () => void;
    reject: (error: Error) => void;
};

type SettlementQueue = {
    pending: Array<() => void>;
    waiters: SettlementWaiter[];
};

function holdSettlement(queue: SettlementQueue, settle: () => void): void {
    queue.pending.push(settle);
    for (const waiter of queue.waiters.splice(0)) {
        waiter.resolve();
    }
}

function settlementPending(queue: SettlementQueue): Promise<void> {
    if (queue.pending.length > 0) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => queue.waiters.push({ resolve, reject }));
}

const installedWriteReleases: Array<() => void> = [];

/**
 * For `afterEach`: settles every held write and stops holding later ones. A save that a failed case left in flight
 * would otherwise keep the project audio storage lock, which it takes from whichever case is then running.
 */
export function releaseHeldIndexedDbWrites(): void {
    for (const release of installedWriteReleases.splice(0)) {
        release();
    }
}

export function installMultiDatabaseIndexedDb(): InstallMultiDatabaseIndexedDbResult {
    const databases = new Map<string, DatabaseState>();
    const audioSettlements: SettlementQueue = { pending: [], waiters: [] };
    const namedProjectSettlements: SettlementQueue = { pending: [], waiters: [] };
    let rejectAudioWrites = false;
    let released = false;
    let pauseAudioSettlements = false;
    let pauseNamedProjectSettlements = false;
    let rejectedAudioWrites = 0;
    const audioWriteRejectionWaiters: SettlementWaiter[] = [];
    const committedWriteLog: { databaseName: string; storeName: string; key: IDBValidKey; value: unknown }[] = [];

    function databaseState(name: string): DatabaseState {
        const existing = databases.get(name);
        if (existing) {
            return existing;
        }
        const created: DatabaseState = {
            activeTransaction: null,
            keyPathsByStore: new Map(),
            indexesByStore: new Map(),
            pendingTransactions: [],
            stores: new Map(),
            version: 0,
        };
        databases.set(name, created);
        return created;
    }

    function upgradeObjectStore(database: DatabaseState, storeName: string): FakeUpgradeObjectStore {
        const indexes = database.indexesByStore.get(storeName);
        if (!indexes) {
            throw new DOMException(`Object store ${storeName} does not exist`, 'NotFoundError');
        }
        return {
            createIndex: (indexName, keyPath, options) => {
                if (indexes.has(indexName)) {
                    throw new DOMException(`Index ${indexName} already exists`, 'ConstraintError');
                }
                indexes.set(indexName, { keyPath, multiEntry: options?.multiEntry ?? false });
                return {};
            },
            indexNames: { contains: (indexName) => indexes.has(indexName) },
            openCursor: () => {
                const request: FakeRequest<null> = { error: null, onerror: null, onsuccess: null, result: null };
                queueMicrotask(() => request.onsuccess?.());
                return request;
            },
        };
    }

    function startNext(database: DatabaseState): void {
        if (database.activeTransaction) {
            return;
        }
        const next = database.pendingTransactions.shift();
        if (!next) {
            return;
        }
        database.activeTransaction = next;
        next.start();
    }

    vi.stubGlobal('indexedDB', {
        open: (name: string, version = 1) => {
            const database = databaseState(name);
            const connection = {
                close: (): void => undefined,
                createObjectStore: (storeName: string, options?: IDBObjectStoreParameters): FakeUpgradeObjectStore => {
                    if (database.stores.has(storeName)) {
                        throw new DOMException(`Object store ${storeName} already exists`, 'ConstraintError');
                    }
                    database.stores.set(storeName, new Map());
                    database.keyPathsByStore.set(storeName, options?.keyPath ?? null);
                    database.indexesByStore.set(storeName, new Map());
                    return upgradeObjectStore(database, storeName);
                },
                objectStoreNames: { contains: (storeName: string): boolean => database.stores.has(storeName) },
                onclose: null as (() => void) | null,
                onversionchange: null as (() => void) | null,
                transaction: (storeNames: string | string[], mode: IDBTransactionMode = 'readonly') => {
                    const scope = typeof storeNames === 'string' ? [storeNames] : [...storeNames];
                    const transaction = new FakeTransaction(
                        name,
                        database,
                        scope,
                        mode,
                        () => rejectAudioWrites,
                        (settle) => holdSettlement(audioSettlements, settle),
                        () => pauseAudioSettlements,
                        (settle) => holdSettlement(namedProjectSettlements, settle),
                        () => pauseNamedProjectSettlements,
                        () => {
                            rejectedAudioWrites++;
                            for (const waiter of audioWriteRejectionWaiters.splice(0)) {
                                waiter.resolve();
                            }
                        },
                        (storeName, key, value) =>
                            committedWriteLog.push({ databaseName: name, storeName, key, value }),
                        () => {
                            database.activeTransaction = null;
                            startNext(database);
                        }
                    );
                    database.pendingTransactions.push(transaction);
                    startNext(database);
                    return transaction;
                },
            };
            const request = {
                error: null as DOMException | null,
                onblocked: null as (() => void) | null,
                onerror: null as (() => void) | null,
                onsuccess: null as (() => void) | null,
                onupgradeneeded: null as ((event: IDBVersionChangeEvent) => void) | null,
                result: connection,
                transaction: {
                    objectStore: (storeName: string) => upgradeObjectStore(database, storeName),
                },
            };
            setTimeout(() => {
                if (version < database.version) {
                    request.error = new DOMException('Requested version is older than the database', 'VersionError');
                    request.onerror?.();
                    return;
                }
                if (version > database.version) {
                    const previousVersion = database.version;
                    const previousKeyPaths = new Map(database.keyPathsByStore);
                    const previousStores = new Map(database.stores);
                    const previousIndexes = new Map(
                        Array.from(
                            database.indexesByStore,
                            ([storeName, indexes]) => [storeName, new Map(indexes)] as const
                        )
                    );
                    try {
                        request.onupgradeneeded?.({
                            oldVersion: previousVersion,
                            newVersion: version,
                        } as IDBVersionChangeEvent);
                    } catch (error) {
                        database.keyPathsByStore = previousKeyPaths;
                        database.stores = previousStores;
                        database.indexesByStore = previousIndexes;
                        database.version = previousVersion;
                        request.error =
                            error instanceof DOMException
                                ? error
                                : new DOMException(
                                      error instanceof Error ? error.message : String(error),
                                      'UnknownError'
                                  );
                        request.onerror?.();
                        return;
                    }
                    database.version = version;
                }
                request.onsuccess?.();
            }, 0);
            return request;
        },
    });

    installedWriteReleases.push(() => {
        released = true;
        pauseAudioSettlements = false;
        pauseNamedProjectSettlements = false;
        for (const settle of audioSettlements.pending.splice(0)) {
            settle();
        }
        for (const settle of namedProjectSettlements.pending.splice(0)) {
            settle();
        }
        const teardownError = new Error('IndexedDB fixture released during teardown');
        for (const waiter of audioSettlements.waiters.splice(0)) {
            waiter.reject(teardownError);
        }
        for (const waiter of namedProjectSettlements.waiters.splice(0)) {
            waiter.reject(teardownError);
        }
        for (const waiter of audioWriteRejectionWaiters.splice(0)) {
            waiter.reject(teardownError);
        }
    });

    return {
        abortAudioWrites: () => {
            rejectAudioWrites = true;
        },
        allowAudioWrites: () => {
            rejectAudioWrites = false;
            pauseAudioSettlements = false;
        },
        audioWriteRejected: () => {
            if (released) {
                return Promise.reject(new Error('IndexedDB fixture released during teardown'));
            }
            if (rejectedAudioWrites > 0) {
                return Promise.resolve();
            }
            return new Promise((resolve, reject) => audioWriteRejectionWaiters.push({ resolve, reject }));
        },
        audioWriteSettlementPending: () => {
            if (released) {
                return Promise.reject(new Error('IndexedDB fixture released during teardown'));
            }
            return settlementPending(audioSettlements);
        },
        committedWrites: (databaseName, storeName, key) =>
            committedWriteLog
                .filter(
                    (write) => write.databaseName === databaseName && write.storeName === storeName && write.key === key
                )
                .map((write) => write.value),
        get: (databaseName, storeName, key) => databases.get(databaseName)?.stores.get(storeName)?.get(key),
        namedProjectWriteSettlementPending: () => {
            if (released) {
                return Promise.reject(new Error('IndexedDB fixture released during teardown'));
            }
            return settlementPending(namedProjectSettlements);
        },
        pauseAudioWriteSettlements: () => {
            if (released) {
                return;
            }
            pauseAudioSettlements = true;
        },
        pauseNamedProjectWriteSettlements: () => {
            if (released) {
                return;
            }
            pauseNamedProjectSettlements = true;
        },
        pendingAudioWriteSettlements: () => audioSettlements.pending.length,
        pendingNamedProjectWriteSettlements: () => namedProjectSettlements.pending.length,
        releaseNextAudioWriteSettlement: () => {
            audioSettlements.pending.shift()?.();
        },
        releaseNextNamedProjectWriteSettlement: () => {
            namedProjectSettlements.pending.shift()?.();
        },
        rejectedAudioWriteCount: () => rejectedAudioWrites,
        resumeAudioWriteSettlements: () => {
            pauseAudioSettlements = false;
        },
        resumeNamedProjectWriteSettlements: () => {
            pauseNamedProjectSettlements = false;
        },
        seed: (databaseName, storeName, key, value) => {
            const store = databaseState(databaseName).stores.get(storeName);
            if (!store) {
                throw new DOMException(`Object store ${storeName} does not exist`, 'NotFoundError');
            }
            store.set(key, cloneValue(value));
        },
    };
}
