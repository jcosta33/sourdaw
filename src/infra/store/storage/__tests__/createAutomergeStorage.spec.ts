import { from } from '@automerge/automerge';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import { createStore } from '../../createStore';
import {
    AutomergeStorageTransactionCommittedError,
    AutomergeStorageTransactionValidationError,
    AutomergeStorageWriteConflictError,
    captureAutomergeStorageTransactionScope,
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStorage,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    getCurrentAutomergeStorageMutationOwner,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '../createAutomergeStorage';
import { rebaseAdapterPendingWrites, type RebaseablePendingWrite } from '../rebaseAdapterPendingWrites';

type TestDoc = {
    [key: string]: unknown;
};

type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;
type TestTransactionScope = Parameters<Parameters<typeof runWithAutomergeStorageTransaction>[1]>[0];

type MutationRecord = {
    docId: string;
    message: string | undefined;
    snapshotTransaction: object | undefined;
};

type CreateTestPortInput = {
    initialDoc?: TestDoc;
    hasDoc?: boolean;
    getSemanticMessage?: () => string | undefined;
};

function readCount(value: unknown): number | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }
    const count = Object.entries(value).find(([key]) => key === 'count')?.[1];
    return typeof count === 'number' ? count : undefined;
}

function sanitizeCount(value: unknown): { count: number } | null {
    const count = readCount(value);
    return count === undefined ? null : { count };
}

const createTestPort = (
    input: CreateTestPortInput = {}
): { doc: TestDoc; mutations: MutationRecord[]; port: TestPort } => {
    const doc = input.initialDoc ?? {};
    const mutations: MutationRecord[] = [];
    const hasDoc = input.hasDoc ?? true;
    const getSemanticMessage = input.getSemanticMessage ?? (() => undefined);

    const port: TestPort = {
        getDoc: () => doc,
        getSemanticMessage,
        hasDoc: () => hasDoc,
        mutateDoc: ({ docId, changeFn, message, snapshotTransaction }) => {
            changeFn(doc);
            mutations.push({ docId, message, snapshotTransaction });
        },
    };

    return { doc, mutations, port };
};

describe('createAutomergeStorage', () => {
    let frameCallback: FrameRequestCallback | null = null;
    let requestAnimationFrameMock: ReturnType<typeof vi.fn<(callback: FrameRequestCallback) => number>>;
    let cancelAnimationFrameMock: ReturnType<typeof vi.fn<(handle: number) => void>>;

    beforeEach(() => {
        frameCallback = null;
        requestAnimationFrameMock = vi.fn((callback: FrameRequestCallback): number => {
            frameCallback = callback;
            return 42;
        });
        cancelAnimationFrameMock = vi.fn();

        vi.stubGlobal('requestAnimationFrame', requestAnimationFrameMock);
        vi.stubGlobal('cancelAnimationFrame', cancelAnimationFrameMock);
        configureAutomergeStoragePort(null);
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    });

    it('should no-op writes and hydrate before the CRDT port is registered', () => {
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        expect(storage.isSupported()).toBe(true);
        expect(() => storage.set({ count: 1 })).not.toThrow();
        expect(storage.get()).toEqual({ count: 1 });
        expect(frameCallback).not.toBeNull();

        frameCallback?.(100);

        expect(() => storage.clear()).not.toThrow();
        expect(storage.get()).toBeNull();
        expect(storage.hydrate?.()).toBe(false);
    });

    it('should preserve store initial data across a late CRDT port registration without writing it back', () => {
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        const store = createStore({
            storage,
            initialData: { count: 7 },
        });

        expect(store.value).toEqual({ count: 7 });
        expect(frameCallback).not.toBeNull();

        frameCallback?.(100);

        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);

        store.hydrate();

        expect(store.value).toEqual({ count: 7 });
        // Audit CC-2 — hydrate is a pure reader. The seeded value stays visible
        // to the UI, but projection must not push it into the document; only a
        // real store write (below) may do that.
        expect(mutations).toEqual([]);
        expect(Object.hasOwn(doc, 'state')).toBe(false);

        store.set({ count: 8 });
        flushAutomergeStorageWrites();

        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction: undefined }]);
        expect(doc.state).toEqual({ count: 8 });
    });

    it('should coalesce frame writes while keeping the first semantic message', () => {
        let semanticMessage: string | undefined = 'first change';
        const { doc, mutations, port } = createTestPort({
            getSemanticMessage: () => semanticMessage,
        });
        configureAutomergeStoragePort(port);

        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        storage.set({ count: 1 });
        semanticMessage = 'second change';
        storage.set({ count: 2 });

        expect(storage.get()).toEqual({ count: 2 });
        expect(requestAnimationFrameMock).toHaveBeenCalledTimes(1);

        frameCallback?.(100);

        expect(mutations).toEqual([{ docId: 'root', message: 'first change', snapshotTransaction: undefined }]);
        expect(doc.state).toEqual({ count: 2 });
    });

    it('commits the coalesced local value when a remote hydrate lands before the frame', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);

        storage.set({ count: 1 });
        doc.state = { count: 2 };
        expect(storage.hydrate?.()).toBe(true);

        frameCallback?.(100);

        expect(doc.state).toEqual({ count: 1 });
        expect(storage.get()).toEqual({ count: 1 });
    });

    /// Regression (template-load e2e): a scoped action write set the store,
    /// a newer commit surfaced a different visible snapshot, and the older
    /// scoped commit then restored its written value inside the adapter without
    /// going through `store.set()` — the UI wedged on the earlier snapshot
    /// unless `recordCommittedWrite` fired `notifyDeferredChange()`.
    it('notifies store subscribers when a scoped commit restores the value a newer commit replaced', () => {
        const { port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        const store = createStore({ storage });
        store.hydrate();

        const seenValues: Array<{ count: number } | null> = [];
        store.subscribe((value) => {
            seenValues.push(value);
        });

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            store.set({ count: 1 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            store.set({ count: 0 });
        });
        tx2.commit();
        expect(seenValues.at(-1)).toEqual({ count: 0 });
        expect(store.value).toEqual({ count: 0 });

        tx1.commit();

        // `tx1.commit()` does not go through `store.set()`, so subscribers only
        // receive `{ count: 1 }` when `recordCommittedWrite` fires `notifyDeferredChange()`.
        expect(seenValues.at(-1)).toEqual({ count: 1 });
        expect(store.value).toEqual({ count: 1 });
    });

    it('should synchronously flush a pending frame before CRDT compaction', () => {
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        storage.set({ count: 7 });

        flushAutomergeStorageWrites();

        expect(cancelAnimationFrameMock).toHaveBeenCalledWith(42);
        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction: undefined }]);
        expect(doc.state).toEqual({ count: 7 });
    });

    it('should coalesce clear into a pending frame before deleting the CRDT key', () => {
        let semanticMessage: string | undefined = 'queued write';
        const { doc, mutations, port } = createTestPort({
            initialDoc: { state: { count: 1 } },
            getSemanticMessage: () => semanticMessage,
        });
        configureAutomergeStoragePort(port);

        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        storage.set({ count: 2 });
        semanticMessage = 'clear write';
        storage.clear();

        expect(cancelAnimationFrameMock).not.toHaveBeenCalled();
        expect(mutations).toEqual([]);
        frameCallback?.(100);
        expect(mutations).toEqual([{ docId: 'root', message: 'queued write', snapshotTransaction: undefined }]);
        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toBeNull();
    });

    it('should hydrate through JSON stripping, fromCrdt normalization, and partial CRDT merge', () => {
        type HydratedState = { count: number; local: string; normalized?: boolean };
        // At runtime hydrate hands fromCrdt the stripped CRDT slot (count only);
        // the spread keeps the mock total over the declared TData contract.
        const fromCrdt = vi.fn((value: HydratedState): HydratedState => {
            expect(Object.hasOwn(value, 'dropped')).toBe(false);
            return { ...value, count: value.count + 1, normalized: true };
        });
        const { port } = createTestPort({
            initialDoc: {
                state: {
                    count: 4,
                    dropped: undefined,
                },
            },
        });
        configureAutomergeStoragePort(port);

        const storage = createAutomergeStorage<HydratedState>('root', 'state', {
            fromCrdt,
            toCrdt: (value) => ({ count: value.count }),
        });

        storage.set({ count: 1, local: 'kept' });

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 5, local: 'kept', normalized: true });
    });

    it.each([
        { label: 'false', value: false },
        { label: 'zero', value: 0 },
        { label: 'empty string', value: '' },
    ])('hydrates the valid falsy value $label', ({ value }) => {
        const { port } = createTestPort({ initialDoc: { state: value } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<boolean | number | string>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toBe(value);
    });

    // Audit CC-2 — this used to assert the opposite: hydrate() wrote the cached
    // value back into the document when the slot was missing. That back-write
    // made the projection a second writer, recursed through the projection
    // bridge, and let a previous project's cache seed a fresh document. The
    // deferred write below is the only sanctioned path into the doc.
    it('should not write cached local data into the doc when hydrate finds a missing key', () => {
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);

        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        storage.set({ count: 9 });

        expect(storage.hydrate?.()).toBe(false);
        expect(mutations).toEqual([]);
        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toEqual({ count: 9 });

        flushAutomergeStorageWrites();

        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction: undefined }]);
        expect(doc.state).toEqual({ count: 9 });
    });

    it('flushes only writes owned by the requested snapshot transaction', () => {
        const snapshotTransaction = {};
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const ownedStorage = createAutomergeStorage<{ count: number }>('root', 'owned');
        const independentStorage = createAutomergeStorage<{ count: number }>('root', 'independent');

        const transaction = runWithAutomergeStorageTransaction(snapshotTransaction, () => {
            ownedStorage.set({ count: 1 });
        });
        independentStorage.set({ count: 2 });

        flushAutomergeStorageWrites(snapshotTransaction);

        expect(mutations).toEqual([]);
        transaction.commit();

        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction }]);
        expect(doc.owned).toEqual({ count: 1 });
        expect(doc.independent).toBeUndefined();

        flushAutomergeStorageWrites();
        expect(mutations).toEqual([
            { docId: 'root', message: undefined, snapshotTransaction },
            { docId: 'root', message: undefined, snapshotTransaction: undefined },
        ]);
        expect(doc.independent).toEqual({ count: 2 });
    });

    it('retains exact write ownership when delayed commits are flushed outside their creation scope', () => {
        const { doc, port } = createTestPort();
        const observedOwners: Array<object | undefined> = [];
        configureAutomergeStoragePort({
            ...port,
            mutateDoc: (input) => {
                observedOwners.push(getCurrentAutomergeStorageMutationOwner());
                port.mutateDoc(input);
            },
        });
        const scopedStorage = createAutomergeStorage<{ count: number }>('root', 'scoped');
        const unscopedStorage = createAutomergeStorage<{ count: number }>('root', 'unscoped');
        let scopedOwner: object | undefined;

        const scopedTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            scopedOwner = getCurrentAutomergeStorageMutationOwner();
            scopedStorage.set({ count: 1 });
        });
        expect(observedOwners).toEqual([]);
        scopedTransaction.commit();

        expect(scopedOwner).toBeDefined();
        expect(observedOwners).toEqual([scopedOwner]);

        unscopedStorage.set({ count: 2 });
        let flushCallerOwner: object | undefined;
        const flushCaller = runWithAutomergeStorageTransaction(undefined, () => {
            flushCallerOwner = getCurrentAutomergeStorageMutationOwner();
            flushAutomergeStorageWrites();
        });
        flushCaller.abort();

        expect(flushCallerOwner).toBeDefined();
        expect(flushCallerOwner).not.toBe(scopedOwner);
        expect(observedOwners).toEqual([scopedOwner, undefined]);
        expect(doc).toEqual({ scoped: { count: 1 }, unscoped: { count: 2 } });
    });

    it('does not coalesce writes with different snapshot owners in one adapter', () => {
        const snapshotTransaction = {};
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        const transaction = runWithAutomergeStorageTransaction(snapshotTransaction, () => {
            storage.set({ count: 1 });
        });
        transaction.commit();
        storage.set({ count: 2 });

        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction }]);
        expect(doc.state).toEqual({ count: 1 });

        flushAutomergeStorageWrites();
        expect(mutations).toEqual([
            { docId: 'root', message: undefined, snapshotTransaction },
            { docId: 'root', message: undefined, snapshotTransaction: undefined },
        ]);
        expect(doc.state).toEqual({ count: 2 });
    });

    it('does not let a superseded pending write revert a newer committed value', () => {
        // The GrooveDropTarget race: an unscoped write (pre-seeded template) is
        // deferred via rAF; a scoped save commits a superset value first; under
        // CPU saturation the stale unscoped write flushes LAST and must not
        // revert the CRDT slot or the cache to its older value.
        const { doc, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ templates: string[] }>('root', 'state');

        storage.set({ templates: ['occupied-name'] });

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ templates: ['occupied-name', 'groove-clip-source-v1'] });
        });
        transaction.commit();
        expect(storage.get()).toEqual({ templates: ['occupied-name', 'groove-clip-source-v1'] });

        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ templates: ['occupied-name', 'groove-clip-source-v1'] });
        expect(doc.state).toEqual({ templates: ['occupied-name', 'groove-clip-source-v1'] });
    });

    it('keeps ordinary supersession when a configured metadata hook captures null', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const reduce = vi.fn(({ captured }: { captured: readonly number[] }) => captured);
        const storage = createAutomergeStorage<{ count: number }, readonly number[]>('root', 'state', {
            writeMetadata: { capture: () => null, reduce },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
        storage.set({ count: 3 });
        transaction.scope(() => storage.set({ count: 4 }));
        transaction.commit();
        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ count: 4 });
        expect(storage.get()).toEqual({ count: 4 });
        expect(reduce).not.toHaveBeenCalled();
    });

    it('keeps the metadata already journaled when a later write captures none', () => {
        const { port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }, readonly number[]>('root', 'state', {
            writeMetadata: {
                captureMode: 'values',
                capture: ({ nextValue }) => (nextValue?.count === 2 ? null : [nextValue?.count ?? 0]),
                reduce: ({ current, captured }) => (current ? [...current, ...captured] : captured),
            },
        });
        expect(storage.hydrate?.()).toBe(true);

        storage.set({ count: 1 });
        storage.set({ count: 2 });

        expect(storage.readOwnPendingWriteMetadata()).toEqual([1]);
    });

    it("reads only the current owner's pending journal, and none once its write rolls back or commits", () => {
        const { port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        let nextTag = 0;
        const storage = createAutomergeStorage<{ count: number }, readonly number[]>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: () => [++nextTag],
                reduce: ({ current, captured }) => (current ? [...current, ...captured] : captured),
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.readOwnPendingWriteMetadata()).toBeNull();

        const rolledBack = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
            storage.set({ count: 2 });
        });
        expect(rolledBack.scope(() => storage.readOwnPendingWriteMetadata())).toEqual([1, 2]);
        expect(storage.readOwnPendingWriteMetadata()).toBeNull();
        rolledBack.abort();

        const committed = runWithAutomergeStorageTransaction(undefined, () => undefined);
        expect(committed.scope(() => storage.readOwnPendingWriteMetadata())).toBeNull();
        committed.scope(() => storage.set({ count: 3 }));
        expect(committed.scope(() => storage.readOwnPendingWriteMetadata())).toEqual([3]);
        committed.commit();
        expect(storage.readOwnPendingWriteMetadata()).toBeNull();

        storage.set({ count: 4 });
        expect(storage.readOwnPendingWriteMetadata()).toEqual([4]);
        const foreign = runWithAutomergeStorageTransaction(undefined, () => undefined);
        expect(foreign.scope(() => storage.readOwnPendingWriteMetadata())).toBeNull();
        foreign.abort();
        flushAutomergeStorageWrites();
        expect(storage.readOwnPendingWriteMetadata()).toBeNull();
    });

    describe('reading the journals of every pending write', () => {
        function createJournaledStorage() {
            const { port } = createTestPort({ initialDoc: { state: { count: 0 } } });
            configureAutomergeStoragePort(port);
            let nextTag = 0;
            const storage = createAutomergeStorage<{ count: number }, readonly number[]>('root', 'state', {
                writeMetadata: {
                    captureMode: 'operation',
                    capture: () => [++nextTag],
                    reduce: ({ current, captured }) => (current ? [...current, ...captured] : captured),
                },
            });
            expect(storage.hydrate?.()).toBe(true);
            return storage;
        }

        it('returns the journal of a pending write, from outside its owner scope', () => {
            const storage = createJournaledStorage();
            expect(storage.readPendingWriteMetadata()).toEqual([]);

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ count: 1 });
                storage.set({ count: 2 });
            });

            expect(storage.readOwnPendingWriteMetadata()).toBeNull();
            expect(storage.readPendingWriteMetadata()).toEqual([[1, 2]]);
            transaction.abort();
        });

        it('returns every owner journal in revision order, whichever owner wrote last', () => {
            const storage = createJournaledStorage();
            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
            first.scope(() => storage.set({ count: 3 }));

            expect(storage.readPendingWriteMetadata()).toEqual([[2], [1, 3]]);
            first.abort();
            second.abort();
        });

        it('shows a reader inside an owner only that owner and the unscoped journal, and one outside every owner all of them', () => {
            const storage = createJournaledStorage();
            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
            storage.set({ count: 3 });

            expect(second.scope(() => storage.readPendingWriteMetadata())).toEqual([[2], [3]]);
            expect(first.scope(() => storage.readPendingWriteMetadata())).toEqual([[1], [3]]);
            expect(storage.readPendingWriteMetadata()).toEqual([[1], [2], [3]]);
            first.abort();
            second.abort();
        });

        it('keeps two scoped owners apart: each reads its own journal and neither reads the other', () => {
            const storage = createJournaledStorage();
            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));

            expect(first.scope(() => storage.readPendingWriteMetadata())).toEqual([[1]]);
            expect(second.scope(() => storage.readPendingWriteMetadata())).toEqual([[2]]);
            first.abort();
            second.abort();
        });

        it('shows a reader outside every owner both journals, and only the survivor after one owner rolls back', () => {
            const storage = createJournaledStorage();
            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
            expect(storage.readPendingWriteMetadata()).toEqual([[1], [2]]);

            first.abort();

            expect(storage.readPendingWriteMetadata()).toEqual([[2]]);
            expect(second.scope(() => storage.readPendingWriteMetadata())).toEqual([[2]]);
            second.abort();
        });

        it('drops the journal of a write once it has committed', () => {
            const storage = createJournaledStorage();
            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
            expect(storage.readPendingWriteMetadata()).toEqual([[1], [2]]);

            first.commit();

            expect(storage.readPendingWriteMetadata()).toEqual([[2]]);
            second.abort();
        });

        it('drops the journal of a write once it has rolled back', () => {
            const storage = createJournaledStorage();
            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));

            first.abort();

            expect(storage.readPendingWriteMetadata()).toEqual([[2]]);
            second.abort();
            expect(storage.readPendingWriteMetadata()).toEqual([]);
        });

        it('keeps returning the write journal after setProjected replaces the visible value', () => {
            const storage = createJournaledStorage();
            const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));

            storage.setProjected?.({ count: 9 });

            expect(storage.get()).toEqual({ count: 9 });
            expect(storage.readPendingWriteMetadata()).toEqual([[1]]);
            transaction.abort();
        });
    });

    it('keeps a preview write journal inside that preview and hands its metadata to the CRDT write', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        let nextTag = 0;
        const mutationMetadata: unknown[] = [];
        const storage = createAutomergeStorage<{ count: number }, readonly number[]>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: () => [++nextTag],
                reduce: ({ current, captured }) => (current ? [...current, ...captured] : captured),
            },
            mutateCrdtWithMetadata: ({ doc: draft, key, metadata, value }) => {
                mutationMetadata.push(metadata);
                draft[key] = value;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const preview = createAutomergeStoragePreview(new Map([['root', from<TestDoc>({ state: { count: 0 } })]]));

        preview.scope(() => {
            expect(storage.readOwnPendingWriteMetadata()).toBeNull();
            storage.set({ count: 1 });
            storage.set({ count: 2 });
            expect(storage.readOwnPendingWriteMetadata()).toEqual([1, 2]);
            expect(storage.get()).toEqual({ count: 2 });
        });

        expect(mutationMetadata).toEqual([[1], [2]]);
        expect(preview.getDocument('root')).toEqual({ state: { count: 2 } });
        expect(storage.readOwnPendingWriteMetadata()).toBeNull();
        expect(storage.get()).toEqual({ count: 0 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc.state).toEqual({ count: 0 });
        preview.release();

        const next = createAutomergeStoragePreview(new Map([['root', from<TestDoc>({ state: { count: 0 } })]]));
        expect(next.scope(() => storage.readOwnPendingWriteMetadata())).toBeNull();
        next.release();
    });

    it('records a preview clear as a clear operation in that preview journal', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }, readonly ('set' | 'clear')[]>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: ({ operation }) => [operation],
                reduce: ({ current, captured }) => (current ? [...current, ...captured] : captured),
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const preview = createAutomergeStoragePreview(new Map([['root', from<TestDoc>({ state: { count: 0 } })]]));

        preview.scope(() => {
            storage.set({ count: 1 });
            storage.clear();
            expect(storage.readOwnPendingWriteMetadata()).toEqual(['set', 'clear']);
            expect(storage.get()).toBeNull();
        });

        expect(preview.getDocument('root')).toEqual({});
        expect(doc.state).toEqual({ count: 0 });
        preview.release();
    });

    it('keeps an empty captured journal on its owner replay path after a newer scoped commit', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const replayed: unknown[] = [];
        const storage = createAutomergeStorage<{ count: number }, readonly number[]>('root', 'state', {
            writeMetadata: {
                capture: () => [],
                reduce: ({ current, captured }) => {
                    const next: number[] = [];
                    if (current) {
                        for (const value of current) {
                            next.push(value);
                        }
                    }
                    next.push(...captured);
                    return next;
                },
            },
            mutateCrdtWithMetadata: ({ authorityValue, metadata, reconcile }) => {
                // This owner's empty journal means no durable operation, even
                // if its optimistic projection differs from current authority.
                replayed.push(metadata);
                reconcile(authorityValue, authorityValue);
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
        storage.set({ count: 3 });
        transaction.scope(() => storage.set({ count: 4 }));
        transaction.commit();
        expect(replayed).toEqual([[]]);
        flushAutomergeStorageWrites();
        expect(replayed).toEqual([[], []]);
        expect(doc.state).toEqual({ count: 0 });
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('still commits a pending write whose last set is newer than the latest commit', () => {
        const { doc, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        storage.set({ count: 1 });

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 2 });
        });
        transaction.commit();

        storage.set({ count: 3 });
        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ count: 3 });
        expect(doc.state).toEqual({ count: 3 });
    });

    it('keeps an unscoped write made after the scoped set but before its commit', () => {
        // The unscoped set is causally NEWER than the scoped set even though
        // the scoped commit lands first — the guard must compare against the
        // committed write's set-time revision, not the commit-time bump
        // (review #601).
        const { doc, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });
        storage.set({ count: 2 });
        transaction.commit();

        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ count: 2 });
        expect(doc.state).toEqual({ count: 2 });
    });

    it('rebases an older open pending write over a later owner commit without snapping back or reverting the document', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; playing: boolean };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            toCrdt: ({ tempo, loopEnd }) => ({ tempo, loopEnd }),
            fromCrdt: (value) => ({ ...value, playing: false }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 140, loopEnd: 8, playing: false });
        });

        storage.set({ ...storage.get()!, loopEnd: 16 });
        storage.flushPendingUnscopedWrite();

        expect(storage.get()).toEqual({ tempo: 110, loopEnd: 16, playing: false });
        expect(doc.state).toEqual({ tempo: 110, loopEnd: 16 });

        tx1.commit();

        expect(doc.state).toEqual({ tempo: 140, loopEnd: 16 });
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, playing: false });
    });

    it('keeps a newer open pending write visible when an older owner commits', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; playing: boolean };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            toCrdt: ({ tempo, loopEnd }) => ({ tempo, loopEnd }),
            fromCrdt: (value) => ({ ...value, playing: false }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const txFirst = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 110, loopEnd: 16, playing: false });
        });
        const txSecond = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ ...storage.get()!, tempo: 140 });
        });

        txFirst.commit();

        expect(doc.state).toEqual({ tempo: 110, loopEnd: 16 });
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, playing: false });

        txSecond.commit();

        expect(doc.state).toEqual({ tempo: 140, loopEnd: 16 });
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, playing: false });
    });

    it('rebases both a scoped transaction write and an unscoped write across hydrate and transaction commit', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8, metronome: false },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; metronome: boolean };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 110, loopEnd: 16, metronome: false });
        });

        storage.set({ ...storage.get()!, tempo: 140 });

        doc.state = { tempo: 110, loopEnd: 8, metronome: true };
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 8, metronome: true });

        tx.commit();

        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, metronome: true });

        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ tempo: 140, loopEnd: 16, metronome: true });
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, metronome: true });
    });

    it('rebases a non-visible open pending write during hydrate so aborting the visible write exposes the rebased value', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8, metronome: false },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; metronome: boolean };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 140, loopEnd: 8, metronome: false });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ ...storage.get()!, loopEnd: 16 });
        });

        doc.state = { tempo: 110, loopEnd: 8, metronome: true };
        expect(storage.hydrate?.()).toBe(true);

        tx2.abort();

        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 8, metronome: true });

        tx1.commit();
        expect(doc.state).toEqual({ tempo: 140, loopEnd: 8, metronome: true });
    });

    it('rebases an open pending write using the store rebasePending hook when another owner commits', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { count: 10, other: 1 },
            },
        });
        configureAutomergeStoragePort(port);
        const rebasePending = vi.fn((args: { baseValue: unknown; pendingValue: unknown; hydratedValue: unknown }) => {
            const pending = args.pendingValue as { count: number; other: number };
            const hydrated = args.hydratedValue as { count: number; other: number };
            return { count: pending.count, other: hydrated.other };
        });

        const storage = createAutomergeStorage<{ count: number; other: number }, string>('root', 'state', {
            writeMetadata: {
                capture: () => 'owner-1',
                reduce: ({ captured }) => captured,
            },
            rebasePending,
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 20, other: 1 });
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ ...storage.get()!, other: 99 });
        });
        tx2.commit();

        expect(storage.get()).toEqual({ count: 10, other: 99 });
        expect(rebasePending).toHaveBeenCalled();

        tx1.commit();
        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ count: 20, other: 99 });
    });

    it('rebases remaining open pending writes during settleStaleCommittedWrite', () => {
        const doc: TestDoc = {
            state: { tempo: 110, loopEnd: 8, metronome: false },
        };
        let conflictNext = false;
        const port: TestPort = {
            getDoc: () => doc,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                if (conflictNext) {
                    doc.state = { tempo: 110, loopEnd: 16, metronome: false };
                    throw new AutomergeStorageWriteConflictError('conflict');
                }
                changeFn(doc);
            },
        };
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; metronome: boolean };

        let injectedConflict = false;
        let conflictError: unknown;
        const storage = createAutomergeStorage<TestType, string>('root', 'state', {
            writeMetadata: {
                capture: () => 'owner-1',
                reduce: ({ captured }) => captured,
            },
        });

        storage.registerInboundProjector?.(({ value }) => {
            if (value?.loopEnd === 16 && !injectedConflict) {
                injectedConflict = true;
                conflictNext = true;
                try {
                    const tx3 = runWithAutomergeStorageTransaction(undefined, () => {
                        storage.set({ tempo: 110, loopEnd: 16, metronome: false });
                    });
                    tx3.commit();
                } catch (error) {
                    conflictError = error;
                } finally {
                    conflictNext = false;
                    doc.state = { tempo: 110, loopEnd: 16, metronome: true };
                }
            }
            return value;
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 140, loopEnd: 8, metronome: false });
        });

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ ...storage.get()!, loopEnd: 16 });
        });
        tx2.commit();

        expect(injectedConflict).toBe(true);
        expect(conflictError).toBeInstanceOf(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, metronome: true });

        tx1.commit();
        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ tempo: 140, loopEnd: 16, metronome: true });
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 16, metronome: true });
    });

    it('does not field-rebase an open pending write with mutateCrdt without toCrdt on another owner commit', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            mutateCrdt: ({ doc: targetDoc, key, value }) => {
                targetDoc[key] = value;
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 2 });
        });
        tx2.commit();

        expect(doc.state).toEqual({ a: 1, b: 2 });
        expect(storage.get()).toEqual({ a: 1, b: 2 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 1 });
        expect(storage.get()).toEqual({ a: 2, b: 1 });
    });

    it('merges crdtEntityIdentity collections by identity when another owner commits', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: {
                    items: [{ key: 'k1', count: 1 }],
                },
            },
        });
        configureAutomergeStoragePort(port);
        type Item = { key: string; count: number };
        type TestType = { items: Item[] };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            crdtEntityIdentity: {
                items: (row) => (typeof row.key === 'string' ? row.key : null),
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({
                items: [
                    { key: 'k1', count: 1 },
                    { key: 'k2', count: 2 },
                ],
            });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({
                items: [
                    { key: 'k1', count: 1 },
                    { key: 'k3', count: 3 },
                ],
            });
        });
        tx2.commit();

        expect(storage.get()?.items).toEqual([
            { key: 'k1', count: 1 },
            { key: 'k3', count: 3 },
        ]);

        tx1.commit();
        expect(doc.state).toEqual({
            items: [
                { key: 'k1', count: 1 },
                { key: 'k2', count: 2 },
                { key: 'k3', count: 3 },
            ],
        });
    });

    it('keeps a cleared local pending as null without acting as authority for sibling pendings', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const txClear = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        const txEdit = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 140, loopEnd: 8 });
        });

        doc.state = { tempo: 110, loopEnd: 16 };
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 8 });

        txEdit.abort();
        expect(storage.get()).toBeNull();
        txClear.abort();
        expect(storage.get()).toEqual({ tempo: 110, loopEnd: 16 });

        const txEditOnTop = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 125, loopEnd: 16 });
        });
        const txCommit = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 110, loopEnd: 32 });
        });
        const txClearOnTop = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        txCommit.commit();

        expect(storage.get()).toBeNull();
        txClearOnTop.abort();
        expect(storage.get()).toEqual({ tempo: 110, loopEnd: 32 });

        txEditOnTop.commit();
        expect(doc.state).toEqual({ tempo: 125, loopEnd: 32 });
        expect(storage.get()).toEqual({ tempo: 125, loopEnd: 32 });

        const txFinalClear = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        txFinalClear.commit();
        expect(Object.hasOwn(doc, 'state')).toBe(false);
    });

    it('re-anchors open pendings across an absent CRDT slot without using hydrateMissing as field-rebase authority', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            hydrateMissing: () => ({ tempo: 120, loopEnd: 4 }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 140, loopEnd: 8 });
        });
        delete doc.state;
        expect(storage.hydrate?.()).toBe(true);

        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toEqual({ tempo: 140, loopEnd: 8 });

        tx1.commit();
        expect(doc.state).toEqual({ tempo: 140, loopEnd: 8 });
    });

    it('preserves a pending write matching a hydrateMissing field without overwriting peer fields after absent-slot hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; peerAdded?: number };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            hydrateMissing: () => ({ tempo: 120, loopEnd: 4 }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, loopEnd: 8 });
        });
        delete doc.state;
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ tempo: 120, loopEnd: 8 });

        doc.state = { tempo: 99, loopEnd: 4, peerAdded: 42 };
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ tempo: 120, loopEnd: 8, peerAdded: 42 });

        tx1.commit();
        expect(doc.state).toEqual({ tempo: 120, loopEnd: 8, peerAdded: 42 });
        expect(storage.get()).toEqual({ tempo: 120, loopEnd: 8, peerAdded: 42 });
    });

    it('preserves a pending write matching a hydrateMissing field on direct commit after absent-slot hydrate and peer population', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number; peerAdded?: number };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            hydrateMissing: () => ({ tempo: 120, loopEnd: 4 }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ tempo: 120, loopEnd: 8 });
        });
        delete doc.state;
        expect(storage.hydrate?.()).toBe(true);

        doc.state = { tempo: 99, loopEnd: 4, peerAdded: 42 };
        tx1.commit();

        expect(doc.state).toEqual({ tempo: 120, loopEnd: 8, peerAdded: 42 });
        expect(storage.get()).toEqual({ tempo: 120, loopEnd: 8, peerAdded: 42 });
    });

    it('does not overwrite a remaining pending write local runtime state during commit rebase without preserveLocalRuntimeStateOnRecompute', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { count: 1, other: 1 },
            },
        });
        configureAutomergeStoragePort(port);
        type LocalType = { count: number; other: number; localTag: string };
        const storage = createAutomergeStorage<LocalType>('root', 'state', {
            toCrdt: ({ count, other }) => ({ count, other }),
            fromCrdt: (value) => ({ ...value, localTag: 'from-crdt' }),
            projectCommittedLocalState: ({ authorityValue, localValue }) => ({
                ...authorityValue,
                localTag: localValue.localTag,
            }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1, other: 10, localTag: 'tx2-local' });
        });
        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 2, other: 10, localTag: 'tx1-local' });
        });
        tx2.commit();

        expect(doc.state).toEqual({ count: 1, other: 10 });
        expect(storage.get()).toEqual({ count: 2, other: 10, localTag: 'tx1-local' });

        tx1.abort();
        expect(storage.get()).toEqual({ count: 1, other: 10, localTag: 'tx1-local' });
    });

    it('keeps an older unscoped metadata-null write superseded when a re-entrant hydrate runs during recordCommittedWrite', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { count: 1 },
            },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');

        let triggeredHydrate = false;
        storage.registerInboundProjector?.(({ value }) => {
            if (value?.count === 2 && !triggeredHydrate) {
                triggeredHydrate = true;
                storage.hydrate?.();
            }
            return value;
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 3 });
        });
        storage.set({ count: 10 });
        tx.scope(() => {
            storage.set({ count: 2 });
        });
        tx.commit();

        expect(triggeredHydrate).toBe(true);
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ count: 2 });
        expect(storage.get()).toEqual({ count: 2 });
    });

    it('rebases an older open pending with crdtEntityIdentity and keeps it visible when a newer write hits a conflict', () => {
        type Item = { key: string; count: number };
        type TestType = { items: Item[] };
        const doc: TestDoc = {
            state: {
                items: [{ key: 'k1', count: 1 }],
            },
        };
        let conflictNext = false;
        const port: TestPort = {
            getDoc: () => doc,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                if (conflictNext) {
                    doc.state = {
                        items: [
                            { key: 'k1', count: 1 },
                            { key: 'k4', count: 4 },
                        ],
                    };
                    throw new AutomergeStorageWriteConflictError('conflict');
                }
                changeFn(doc);
            },
        };
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            crdtEntityIdentity: {
                items: (row) => (typeof row.key === 'string' ? row.key : null),
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({
                items: [
                    { key: 'k1', count: 1 },
                    { key: 'k2', count: 2 },
                ],
            });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({
                items: [
                    { key: 'k1', count: 1 },
                    { key: 'k3', count: 3 },
                ],
            });
        });

        conflictNext = true;
        expect(() => tx2.commit()).toThrow(AutomergeStorageWriteConflictError);
        tx2.abort();

        expect(storage.get()?.items).toEqual([
            { key: 'k1', count: 1 },
            { key: 'k2', count: 2 },
            { key: 'k4', count: 4 },
        ]);

        conflictNext = false;
        tx1.commit();
        expect(doc.state).toEqual({
            items: [
                { key: 'k1', count: 1 },
                { key: 'k2', count: 2 },
                { key: 'k4', count: 4 },
            ],
        });
    });

    it('rebases a re-entrant set triggered inside hydrate inboundProjector instead of abandoning it', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { tempo: 110, loopEnd: 8 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { tempo: number; loopEnd: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        let injected = false;
        storage.registerInboundProjector?.(({ value }) => {
            if (value?.tempo === 130 && !injected) {
                injected = true;
                storage.set({ ...value, loopEnd: 16 });
            }
            return value;
        });

        expect(storage.hydrate?.()).toBe(true);

        doc.state = { tempo: 130, loopEnd: 8 };
        expect(storage.hydrate?.()).toBe(true);
        expect(injected).toBe(true);
        expect(storage.get()).toEqual({ tempo: 130, loopEnd: 16 });

        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ tempo: 130, loopEnd: 16 });
        expect(storage.get()).toEqual({ tempo: 130, loopEnd: 16 });
    });

    it('sets flushBaseUnknown in rebaseAdapterPendingWrites absent branch when captureDocumentPresence returns undefined', () => {
        type TestValue = { count: number };
        const makePending = (revision: number): RebaseablePendingWrite<TestValue, never> => ({
            baseDocumentPresence: { slot: { count: 1 } },
            baseValue: { count: 1 },
            flushBaseUnknown: false,
            metadata: null,
            revision,
            scoped: true,
            value: { count: 2 },
            write: { commitOwner: {} },
        });

        let nextRev = 10;
        const unknownPresencePending = makePending(5);
        rebaseAdapterPendingWrites<TestValue, never>({
            key: 'state',
            activePendings: [unknownPresencePending],
            authority: { kind: 'absent', fallbackBaseValue: { count: 0 } },
            crdtEntityIdentity: undefined,
            hasReplayableFlush: true,
            toCrdt: undefined,
            sameDurableValue: (left, right) => Object.is(left, right),
            rebasePending: undefined,
            freezeMetadata: (metadata) => metadata,
            guardInboundValue: (value) => value,
            projectLocalState: (authorityValue) => authorityValue,
            captureDocumentPresence: () => undefined,
            allocateRevision: () => ++nextRev,
            trustProvenanceBaseOnReplay: false,
            shouldAdvanceRevision: () => false,
            isCurrentPending: () => true,
        });

        expect(unknownPresencePending.baseValue).toEqual({ count: 0 });
        expect(unknownPresencePending.baseDocumentPresence).toBeUndefined();
        expect(unknownPresencePending.flushBaseUnknown).toBe(true);
        expect(unknownPresencePending.revision).toBe(5);

        const knownPresencePending = makePending(6);
        rebaseAdapterPendingWrites<TestValue, never>({
            key: 'state',
            activePendings: [knownPresencePending],
            authority: { kind: 'absent', fallbackBaseValue: null },
            crdtEntityIdentity: undefined,
            hasReplayableFlush: true,
            toCrdt: undefined,
            sameDurableValue: (left, right) => Object.is(left, right),
            rebasePending: undefined,
            freezeMetadata: (metadata) => metadata,
            guardInboundValue: (value) => value,
            projectLocalState: (authorityValue) => authorityValue,
            captureDocumentPresence: () => ({ slot: undefined }),
            allocateRevision: () => ++nextRev,
            trustProvenanceBaseOnReplay: false,
            shouldAdvanceRevision: () => true,
            isCurrentPending: () => true,
        });

        expect(knownPresencePending.baseValue).toBeNull();
        expect(knownPresencePending.baseDocumentPresence).toEqual({ slot: undefined });
        expect(knownPresencePending.flushBaseUnknown).toBe(false);
        expect(knownPresencePending.revision).toBe(11);
    });

    it('replays a deferred-baseline flushBaseUnknown pending over a later commit without toCrdt', () => {
        type TestType = { a: number; b: number; peerAdded?: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        storage.set({ a: 1, b: 1 });
        frameCallback?.(100);

        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1 },
            },
        });
        configureAutomergeStoragePort(port);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 99, peerAdded: 42 });
        });
        tx2.commit();

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, peerAdded: 42 });
        expect(storage.get()).toEqual({ a: 2, b: 99, peerAdded: 42 });
    });

    it('preserves a toCrdt open pending write created over an absent slot across hydrate when a peer populates the slot', () => {
        const { doc, port } = createTestPort({
            initialDoc: {},
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b?: number; peerAdded?: number; playing: boolean };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            toCrdt: ({ a, b, peerAdded }) => {
                const durable: Partial<TestType> = { a };
                if (b !== undefined) {
                    durable.b = b;
                }
                if (peerAdded !== undefined) {
                    durable.peerAdded = peerAdded;
                }
                return durable;
            },
            fromCrdt: (value) => ({ ...value, playing: false }),
        });

        expect(storage.hydrate?.()).toBe(false);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, playing: true });
        });

        doc.state = { a: 1, b: 99, peerAdded: 42 };
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ a: 2, b: 99, peerAdded: 42, playing: false });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, peerAdded: 42 });
        expect(storage.get()).toEqual({ a: 2, b: 99, peerAdded: 42, playing: false });
    });

    it('replays a known-null-base pending created over an absent slot across subsequent commits', () => {
        const { doc, port } = createTestPort({
            initialDoc: {},
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; peerAdded?: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 1, peerAdded: 42 });
        });
        tx2.commit();
        expect(doc.state).toEqual({ a: 1, b: 1, peerAdded: 42 });

        const tx3 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 99, peerAdded: 42 });
        });
        tx3.commit();
        expect(doc.state).toEqual({ a: 1, b: 99, peerAdded: 42 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, peerAdded: 42 });
        expect(storage.get()).toEqual({ a: 2, b: 99, peerAdded: 42 });
    });

    it('preserves baseValue and flushBaseUnknown when replay cannot run without toCrdt', () => {
        type TestValue = { count: number };
        const nullBasePending: RebaseablePendingWrite<TestValue, never> = {
            baseDocumentPresence: undefined,
            baseValue: null,
            flushBaseUnknown: true,
            metadata: null,
            revision: 2,
            scoped: true,
            value: { count: 2 },
            write: { commitOwner: {} },
        };

        let nextRev = 10;
        rebaseAdapterPendingWrites<TestValue, never>({
            key: 'state',
            activePendings: [nullBasePending],
            authority: {
                kind: 'present',
                authorityValue: { count: 99 },
                rawValueCount: 1,
                document: { state: { count: 99 } },
            },
            crdtEntityIdentity: undefined,
            hasReplayableFlush: true,
            toCrdt: undefined,
            sameDurableValue: (left, right) => Object.is(left, right),
            rebasePending: undefined,
            freezeMetadata: (metadata) => metadata,
            guardInboundValue: (value) => value,
            projectLocalState: (authorityValue) => authorityValue,
            captureDocumentPresence: () => ({ slot: { count: 99 } }),
            allocateRevision: () => ++nextRev,
            trustProvenanceBaseOnReplay: true,
            shouldAdvanceRevision: () => true,
            isCurrentPending: () => true,
        });

        expect(nullBasePending.baseValue).toBeNull();
        expect(nullBasePending.baseDocumentPresence).toBeUndefined();
        expect(nullBasePending.flushBaseUnknown).toBe(true);
        expect(nullBasePending.value).toEqual({ count: 2 });

        const guardRejectedPending: RebaseablePendingWrite<TestValue, never> = {
            baseDocumentPresence: undefined,
            baseValue: { count: 1 },
            flushBaseUnknown: true,
            metadata: null,
            revision: 3,
            scoped: true,
            value: { count: 2 },
            write: { commitOwner: {} },
        };

        rebaseAdapterPendingWrites<TestValue, never>({
            key: 'state',
            activePendings: [guardRejectedPending],
            authority: {
                kind: 'present',
                authorityValue: { count: 99 },
                rawValueCount: 1,
                document: { state: { count: 99 } },
            },
            crdtEntityIdentity: undefined,
            hasReplayableFlush: true,
            toCrdt: undefined,
            sameDurableValue: (left, right) => Object.is(left, right),
            rebasePending: undefined,
            freezeMetadata: (metadata) => metadata,
            guardInboundValue: () => ({ count: 0 }),
            projectLocalState: (authorityValue) => authorityValue,
            captureDocumentPresence: () => ({ slot: { count: 99 } }),
            allocateRevision: () => ++nextRev,
            trustProvenanceBaseOnReplay: true,
            shouldAdvanceRevision: () => true,
            isCurrentPending: () => true,
        });

        expect(guardRejectedPending.baseValue).toEqual({ count: 1 });
        expect(guardRejectedPending.baseDocumentPresence).toBeUndefined();
        expect(guardRejectedPending.flushBaseUnknown).toBe(true);
        expect(guardRejectedPending.value).toEqual({ count: 0 });
    });

    it('does not advance an older middle pending above a newer commit during settleStaleCommittedWrite', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 1 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 1 });
        });
        const txMid = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ ...storage.get()!, c: 9 });
        });

        let injectedNewer = false;
        storage.registerInboundProjector?.(({ value }) => {
            if (value?.a === 2 && value?.b === 1 && !injectedNewer) {
                injectedNewer = true;
                const txNewer = runWithAutomergeStorageTransaction(undefined, () => {
                    storage.set({ a: 2, b: 99, c: 1 });
                });
                txNewer.commit();
            }
            return value;
        });

        tx1.commit();

        expect(injectedNewer).toBe(true);
        expect(doc.state).toEqual({ a: 2, b: 99, c: 1 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 1 });

        txMid.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 9 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 9 });
    });

    it('keeps an older open pending hidden behind a newer commit across hydrate while still rebasing it for commit', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 1 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 1 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 99, c: 1 });
        });
        tx2.commit();
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 1 });

        doc.state = { a: 1, b: 99, c: 5 };
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 5 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 5 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 5 });
    });

    it('keeps an older open pending hidden behind a newer commit across write conflict while still rebasing it for commit', () => {
        const doc: TestDoc = {
            state: { a: 1, b: 1, c: 1 },
        };
        let conflictNext = false;
        const port: TestPort = {
            getDoc: () => doc,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                if (conflictNext) {
                    doc.state = { a: 1, b: 99, c: 5 };
                    throw new AutomergeStorageWriteConflictError('conflict');
                }
                changeFn(doc);
            },
        };
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 1 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 99, c: 1 });
        });
        tx2.commit();
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 1 });

        conflictNext = true;
        const tx3 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 99, c: 3 });
        });
        expect(() => tx3.commit()).toThrow(AutomergeStorageWriteConflictError);
        conflictNext = false;

        expect(storage.get()).toEqual({ a: 1, b: 99, c: 5 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 5 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 5 });
    });

    it('commits same-document keys in one Automerge mutation', () => {
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);

        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.set({ imported: true });
            midiStorage.set({ imported: true });
        });
        transaction.commit();
        transaction.abort();

        frameCallback?.(100);

        expect(mutations).toHaveLength(1);
        expect(doc).toEqual({
            tracks: { imported: true },
            midi: { imported: true },
        });
    });

    it.each(['supplied', 'captured'] as const)(
        'refuses a %s transaction scope that a publication listener re-enters during commit',
        (scopeKind) => {
            const documents = new Map<string, TestDoc>([
                ['document-a', { state: { count: 0 } }],
                ['document-b', { state: { count: 0 } }],
            ]);
            const mutationCalls: string[] = [];
            const listenerFailures: unknown[] = [];
            let listenerCallbackEntries = 0;
            let publicationListener: (() => void) | undefined;
            const port: TestPort = {
                getDoc: (docId) => documents.get(docId),
                getSemanticMessage: () => undefined,
                hasDoc: (docId) => documents.has(docId),
                mutateDoc: ({ docId, changeFn }) => {
                    const current = documents.get(docId);
                    if (!current) {
                        throw new Error(`Document not found: ${docId}`);
                    }
                    const candidate = structuredClone(current);
                    changeFn(candidate);
                    documents.set(docId, candidate);
                    mutationCalls.push(docId);
                    if (docId === 'document-a' && publicationListener) {
                        const listener = publicationListener;
                        publicationListener = undefined;
                        try {
                            listener();
                        } catch (error) {
                            // The production repository catches listener failures
                            // after publishing the changed document.
                            listenerFailures.push(error);
                        }
                    }
                },
            };
            configureAutomergeStoragePort(port);
            const storageA = createAutomergeStorage<{ count: number }>('document-a', 'state');
            const storageB = createAutomergeStorage<{ count: number }>('document-b', 'state');
            expect(storageA.hydrate?.()).toBe(true);
            expect(storageB.hydrate?.()).toBe(true);

            let suppliedScope: TestTransactionScope | undefined;
            let capturedScope: TestTransactionScope | undefined;
            const transaction = runWithAutomergeStorageTransaction(undefined, (scope) => {
                suppliedScope = scope;
                capturedScope = captureAutomergeStorageTransactionScope();
                storageA.set({ count: 1 });
            });
            const selectedScope = scopeKind === 'supplied' ? suppliedScope : capturedScope;
            if (!selectedScope) {
                throw new Error(`${scopeKind} transaction scope was not captured`);
            }
            publicationListener = () =>
                selectedScope(() => {
                    listenerCallbackEntries += 1;
                    storageB.set({ count: 1 });
                });

            transaction.commit();

            expect(listenerFailures).toHaveLength(1);
            expect(listenerCallbackEntries).toBe(0);
            expect(listenerFailures[0]).toBeInstanceOf(Error);
            expect(storageA.get()).toEqual({ count: 1 });
            expect(storageB.get()).toEqual({ count: 0 });
            expect(documents.get('document-a')).toEqual({ state: { count: 1 } });
            expect(documents.get('document-b')).toEqual({ state: { count: 0 } });
            expect(mutationCalls).toEqual(['document-a']);
            expect(countPendingAutomergeStorageWrites()).toBe(0);

            flushAutomergeStorageWrites();

            expect(documents.get('document-b')).toEqual({ state: { count: 0 } });
            expect(mutationCalls).toEqual(['document-a']);
            expect(countPendingAutomergeStorageWrites()).toBe(0);
        }
    );

    it.each([
        { operation: 'set', settlement: 'commit' },
        { operation: 'clear', settlement: 'commit' },
        { operation: 'set', settlement: 'abort' },
        { operation: 'clear', settlement: 'abort' },
    ] as const)('refuses $operation from an already-entered scope after $settlement', ({ operation, settlement }) => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => undefined);

        expect(() =>
            transaction.scope(() => {
                transaction[settlement]();
                if (operation === 'set') {
                    storage.set({ count: 1 });
                } else {
                    storage.clear();
                }
            })
        ).toThrow(Error);

        expect(storage.get()).toEqual({ count: 0 });
        expect(doc).toEqual({ state: { count: 0 } });
        expect(mutations).toEqual([]);
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ count: 0 });
        expect(doc).toEqual({ state: { count: 0 } });
        expect(mutations).toEqual([]);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it.each([
        'supplied scope',
        'captured scope',
        'set',
        'clear',
        'commit',
        'abort',
        'commit validator registration',
        'document validator registration',
    ] as const)('freezes same-owner %s before commit validators run', (attempt) => {
        const { doc, mutations, port } = createTestPort({
            initialDoc: { primary: { count: 0 }, secondary: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        const primaryStorage = createAutomergeStorage<{ count: number }>('root', 'primary');
        const secondaryStorage = createAutomergeStorage<{ count: number }>('root', 'secondary');
        expect(primaryStorage.hydrate?.()).toBe(true);
        expect(secondaryStorage.hydrate?.()).toBe(true);

        let suppliedScope: TestTransactionScope | undefined;
        let capturedScope: TestTransactionScope | undefined;
        let validatorCallbackEntries = 0;
        const transaction = runWithAutomergeStorageTransaction(undefined, (scope) => {
            suppliedScope = scope;
            capturedScope = captureAutomergeStorageTransactionScope();
            primaryStorage.set({ count: 1 });
        });
        const validatedSuppliedScope = suppliedScope;
        const validatedCapturedScope = capturedScope;
        if (!validatedSuppliedScope || !validatedCapturedScope) {
            throw new Error('transaction scopes were not captured');
        }
        transaction.validateCommit(() => {
            switch (attempt) {
                case 'supplied scope':
                    validatedSuppliedScope(() => {
                        validatorCallbackEntries += 1;
                        secondaryStorage.set({ count: 1 });
                    });
                    break;
                case 'captured scope':
                    validatedCapturedScope(() => {
                        validatorCallbackEntries += 1;
                        secondaryStorage.set({ count: 1 });
                    });
                    break;
                case 'set':
                    secondaryStorage.set({ count: 1 });
                    break;
                case 'clear':
                    secondaryStorage.clear();
                    break;
                case 'commit':
                    transaction.commit();
                    break;
                case 'abort':
                    transaction.abort();
                    break;
                case 'commit validator registration':
                    transaction.validateCommit(() => null);
                    break;
                case 'document validator registration':
                    transaction.validateDocument('root', () => null);
                    break;
            }
            return null;
        });

        expect(() => transaction.scope(() => transaction.commit())).toThrow(/committing/);
        expect(validatorCallbackEntries).toBe(0);
        expect(mutations).toEqual([]);
        expect(doc).toEqual({ primary: { count: 0 }, secondary: { count: 0 } });

        transaction.scope(() => primaryStorage.set({ count: 0 }));
        transaction.abort();

        expect(primaryStorage.get()).toEqual({ count: 0 });
        expect(secondaryStorage.get()).toEqual({ count: 0 });
        expect(doc).toEqual({ primary: { count: 0 }, secondary: { count: 0 } });
        expect(mutations).toEqual([]);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('restores an uncommitted transaction to open after its document mutation refuses', () => {
        const doc: TestDoc = { state: { count: 0 } };
        const commitFailure = new Error('CRDT commit refused before publication');
        let mutationAttempts = 0;
        const port: TestPort = {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: () => {
                mutationAttempts += 1;
                throw commitFailure;
            },
        };
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });

        expect(() => transaction.commit()).toThrow(commitFailure);
        expect(storage.get()).toEqual({ count: 1 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        transaction.scope(() => storage.set({ count: 0 }));
        transaction.abort();

        expect(mutationAttempts).toBe(1);
        expect(storage.get()).toEqual({ count: 0 });
        expect(doc).toEqual({ state: { count: 0 } });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('keeps a partially published transaction closed to every same-owner scope', () => {
        const documents = new Map<string, TestDoc>([
            ['document-a', { state: { count: 0 } }],
            ['document-b', { state: { count: 0 } }],
        ]);
        const mutationCalls: string[] = [];
        const port: TestPort = {
            getDoc: (docId) => documents.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => documents.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                mutationCalls.push(docId);
                if (docId === 'document-b') {
                    throw new Error('second document refused');
                }
                const candidate = structuredClone(documents.get(docId) ?? {});
                changeFn(candidate);
                documents.set(docId, candidate);
            },
        };
        configureAutomergeStoragePort(port);
        const storageA = createAutomergeStorage<{ count: number }>('document-a', 'state');
        const storageB = createAutomergeStorage<{ count: number }>('document-b', 'state');
        expect(storageA.hydrate?.()).toBe(true);
        expect(storageB.hydrate?.()).toBe(true);
        let suppliedScope: TestTransactionScope | undefined;
        let capturedScope: TestTransactionScope | undefined;
        const transaction = runWithAutomergeStorageTransaction(undefined, (scope) => {
            suppliedScope = scope;
            capturedScope = captureAutomergeStorageTransactionScope();
            storageA.set({ count: 1 });
            storageB.set({ count: 1 });
        });
        const validatedSuppliedScope = suppliedScope;
        const validatedCapturedScope = capturedScope;
        if (!validatedSuppliedScope || !validatedCapturedScope) {
            throw new Error('transaction scopes were not captured');
        }

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
        let callbackEntries = 0;
        expect(() =>
            validatedSuppliedScope(() => {
                callbackEntries += 1;
            })
        ).toThrow(Error);
        expect(() =>
            validatedCapturedScope(() => {
                callbackEntries += 1;
            })
        ).toThrow(Error);
        transaction.abort();

        expect(callbackEntries).toBe(0);
        expect(storageA.get()).toEqual({ count: 1 });
        expect(storageB.get()).toEqual({ count: 0 });
        expect(documents.get('document-a')).toEqual({ state: { count: 1 } });
        expect(documents.get('document-b')).toEqual({ state: { count: 0 } });
        expect(mutationCalls).toEqual(['document-a', 'document-b']);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('allows a distinct transaction owner to commit from a publication listener', () => {
        const documents = new Map<string, TestDoc>([
            ['document-a', { state: { count: 0 } }],
            ['document-b', { state: { count: 0 } }],
        ]);
        const mutationCalls: string[] = [];
        let publicationListener: (() => void) | undefined;
        const port: TestPort = {
            getDoc: (docId) => documents.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => documents.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const candidate = structuredClone(documents.get(docId) ?? {});
                changeFn(candidate);
                documents.set(docId, candidate);
                mutationCalls.push(docId);
                if (docId === 'document-a' && publicationListener) {
                    const listener = publicationListener;
                    publicationListener = undefined;
                    listener();
                }
            },
        };
        configureAutomergeStoragePort(port);
        const storageA = createAutomergeStorage<{ count: number }>('document-a', 'state');
        const storageB = createAutomergeStorage<{ count: number }>('document-b', 'state');
        expect(storageA.hydrate?.()).toBe(true);
        expect(storageB.hydrate?.()).toBe(true);
        const outerTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storageA.set({ count: 1 });
        });
        publicationListener = () => {
            const nestedTransaction = runWithAutomergeStorageTransaction(undefined, () => {
                storageB.set({ count: 1 });
            });
            nestedTransaction.commit();
        };

        outerTransaction.commit();

        expect(storageA.get()).toEqual({ count: 1 });
        expect(storageB.get()).toEqual({ count: 1 });
        expect(documents.get('document-a')).toEqual({ state: { count: 1 } });
        expect(documents.get('document-b')).toEqual({ state: { count: 1 } });
        expect(mutationCalls).toEqual(['document-a', 'document-b']);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('keeps both supplied and captured scopes writable before commit starts', () => {
        const { doc, mutations, port } = createTestPort({
            initialDoc: { first: { count: 0 }, second: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        const firstStorage = createAutomergeStorage<{ count: number }>('root', 'first');
        const secondStorage = createAutomergeStorage<{ count: number }>('root', 'second');
        expect(firstStorage.hydrate?.()).toBe(true);
        expect(secondStorage.hydrate?.()).toBe(true);
        let suppliedScope: TestTransactionScope | undefined;
        let capturedScope: TestTransactionScope | undefined;
        const transaction = runWithAutomergeStorageTransaction(undefined, (scope) => {
            suppliedScope = scope;
            capturedScope = captureAutomergeStorageTransactionScope();
        });
        if (!suppliedScope || !capturedScope) {
            throw new Error('transaction scopes were not captured');
        }

        suppliedScope(() => firstStorage.set({ count: 1 }));
        capturedScope(() => secondStorage.set({ count: 1 }));
        transaction.commit();

        expect(firstStorage.get()).toEqual({ count: 1 });
        expect(secondStorage.get()).toEqual({ count: 1 });
        expect(doc).toEqual({ first: { count: 1 }, second: { count: 1 } });
        expect(mutations).toHaveLength(1);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('validates the staged document inside the mutation and rolls it back on rejection', () => {
        const doc: TestDoc = { state: { count: 0 } };
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                const draft = structuredClone(doc);
                changeFn(draft);
                for (const key of Object.keys(doc)) {
                    delete doc[key];
                }
                Object.assign(doc, draft);
            },
        });
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });
        transaction.validateDocument('root', (stagedDocument) =>
            (stagedDocument.state as { count: number }).count === 1 ? 'staged document rejected' : null
        );

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionValidationError);
        transaction.abort();

        expect(doc).toEqual({ state: { count: 0 } });
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('does not commit a compensated action-owner write that returns to its cached base', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
            storage.set({ count: 0 });
        });

        frameCallback?.(100);
        expect(mutations).toEqual([]);
        transaction.abort();
        transaction.abort();
        transaction.commit();

        expect(storage.get()).toEqual({ count: 0 });
        expect(doc.state).toEqual({ count: 0 });
        expect(mutations).toEqual([]);
    });

    it('aborts every same-owner adapter before its animation frame and restores each cached base', () => {
        const { doc, mutations, port } = createTestPort({
            initialDoc: { tracks: { imported: false }, midi: { imported: false } },
        });
        configureAutomergeStoragePort(port);
        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');
        expect(arrangementStorage.hydrate?.()).toBe(true);
        expect(midiStorage.hydrate?.()).toBe(true);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.set({ imported: true });
            midiStorage.set({ imported: true });
        });
        const scheduledFrames = requestAnimationFrameMock.mock.calls.map(([callback]) => callback);

        transaction.abort();
        for (const scheduledFrame of scheduledFrames) {
            scheduledFrame(100);
        }

        expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(2);
        expect(arrangementStorage.get()).toEqual({ imported: false });
        expect(midiStorage.get()).toEqual({ imported: false });
        expect(doc).toEqual({ tracks: { imported: false }, midi: { imported: false } });
        expect(mutations).toEqual([]);
    });

    it('preserves a committed overlapping owner when an earlier owner aborts', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);

        const firstTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });
        const secondTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 2 });
        });

        secondTransaction.commit();
        firstTransaction.abort();

        expect(storage.get()).toEqual({ count: 2 });
        expect(doc.state).toEqual({ count: 2 });
        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction: undefined }]);
    });

    it('does not resurrect an earlier aborted owner when a later overlapping owner also aborts', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);

        const firstTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });
        const secondTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 2 });
        });

        firstTransaction.abort();
        expect(storage.get()).toEqual({ count: 2 });
        secondTransaction.abort();

        expect(storage.get()).toEqual({ count: 0 });
        expect(doc.state).toEqual({ count: 0 });
        expect(mutations).toEqual([]);
    });

    it('keeps adapter cache aligned with overlapping owners committed in terminal order', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);

        const firstTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });
        const secondTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 2 });
        });

        secondTransaction.commit();
        firstTransaction.commit();

        expect(storage.get()).toEqual({ count: 1 });
        expect(doc.state).toEqual({ count: 1 });
        expect(mutations).toHaveLength(2);
    });

    it('reports ambiguous durability without persisting one key when a same-document commit fails', () => {
        const doc: TestDoc = {};
        const port: TestPort = {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                const candidate = { ...doc };
                changeFn(candidate);
                if (Object.hasOwn(candidate, 'midi')) {
                    throw new Error('MIDI write failed');
                }
                for (const key of Object.keys(doc)) {
                    delete doc[key];
                }
                Object.assign(doc, candidate);
            },
        };
        configureAutomergeStoragePort(port);

        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.set({ imported: true });
            midiStorage.set({ imported: true });
        });

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
        expect(doc).toEqual({});
    });

    it('restores the adapter cache and rethrows when mutateDoc fails before it applies the change', () => {
        const doc: TestDoc = { state: { count: 0 } };
        const commitFailure = new Error('CRDT commit failed');
        const port: TestPort = {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: () => {
                throw commitFailure;
            },
        };
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });

        expect(() => transaction.commit()).toThrow(commitFailure);
        transaction.abort();
        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ count: 0 });
        expect(doc.state).toEqual({ count: 0 });
    });

    it('rethrows a slot mutation that refuses, without reporting the transaction as committed', () => {
        const doc: TestDoc = { state: { count: 0 } };
        const refusal = new Error('Unsupported slot schema version: 2');
        const port: TestPort = {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            // Models Automerge's `change()`: the callback runs against the
            // document and the transaction is rolled back if it throws.
            mutateDoc: ({ changeFn }) => {
                const candidate: TestDoc = structuredClone(doc);
                changeFn(candidate);
                for (const key of Object.keys(doc)) {
                    delete doc[key];
                }
                Object.assign(doc, candidate);
            },
        };
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            mutateCrdt: () => {
                throw refusal;
            },
        });
        expect(storage.hydrate?.()).toBe(true);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });

        expect(() => transaction.commit()).toThrow(refusal);
        transaction.abort();
        flushAutomergeStorageWrites();

        expect(storage.get()).toEqual({ count: 0 });
        expect(doc.state).toEqual({ count: 0 });
    });

    it('deletes a cleared slot without calling the legacy non-null mutation hook', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 4 } } });
        configureAutomergeStoragePort(port);
        const mutateCrdt = vi.fn();
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', { mutateCrdt });
        expect(storage.hydrate?.()).toBe(true);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.clear());
        transaction.commit();

        expect(mutateCrdt).not.toHaveBeenCalled();
        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toBeNull();
    });

    it('preserves a write authored by a conflict-cleanup notification under its own owner', () => {
        const refusal = new AutomergeStorageWriteConflictError('state changed');
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }, { expected: number }>('root', 'state', {
            writeMetadata: {
                captureMode: 'values',
                capture: ({ beforeValue }) => ({ expected: beforeValue?.count ?? -1 }),
                reduce: ({ captured }) => captured,
            },
            mutateCrdtWithMetadata: ({ authorityValue, metadata, reconcile, value }) => {
                if (metadata?.expected !== authorityValue?.count) {
                    throw refusal;
                }
                reconcile(value, authorityValue);
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        let authoredDuringCleanup = false;
        storage.subscribe?.(() => {
            if (authoredDuringCleanup) {
                return;
            }
            authoredDuringCleanup = true;
            storage.set({ count: 3 });
        });
        storage.set({ count: 1 });
        const refusedFrame = requestAnimationFrameMock.mock.calls[0]?.[0];
        doc.state = { count: 2 };

        refusedFrame?.(0);
        const authored = authoredDuringCleanup;
        const visible = storage.get();
        const pending = countPendingAutomergeStorageWrites();
        const successorFrame = requestAnimationFrameMock.mock.calls[1]?.[0];
        successorFrame?.(0);
        const persisted = structuredClone(doc.state);
        if (!authored || !successorFrame) {
            configureAutomergeStoragePort(null);
            flushAutomergeStorageWrites();
        }

        expect(authored).toBe(true);
        expect(visible).toEqual({ count: 3 });
        expect(pending).toBe(1);
        expect(successorFrame).toBeTypeOf('function');
        expect(persisted).toEqual({ count: 3 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('retires every refused slot even when one authority refresh throws', () => {
        const refusal = new AutomergeStorageWriteConflictError('group changed');
        const refreshFailure = new Error('second authority refresh failed');
        const doc: TestDoc = { first: { count: 0 }, second: { count: 0 } };
        let authorityReadCount = 0;
        let failAuthorityRefresh = false;
        configureAutomergeStoragePort({
            getDoc: () => {
                authorityReadCount += 1;
                if (failAuthorityRefresh && authorityReadCount === 2) {
                    throw refreshFailure;
                }
                return doc;
            },
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                const candidate = structuredClone(doc);
                changeFn(candidate);
                for (const key of Object.keys(doc)) {
                    delete doc[key];
                }
                Object.assign(doc, candidate);
            },
        });
        const first = createAutomergeStorage<{ count: number }>('root', 'first', {
            mutateCrdt: () => {
                throw refusal;
            },
        });
        const second = createAutomergeStorage<{ count: number }>('root', 'second');
        expect(first.hydrate?.()).toBe(true);
        expect(second.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            first.set({ count: 1 });
            second.set({ count: 1 });
        });
        // The counter watches authority refreshes during refused-commit
        // handling, one per adapter. Set-time work (hydrating the pending's
        // base-capture snapshot) also reads the document and is none of this
        // pin's business, so the window opens after the writes are buffered.
        authorityReadCount = 0;
        failAuthorityRefresh = true;

        try {
            let observed: unknown;
            try {
                transaction.commit();
            } catch (error) {
                observed = error;
            }
            expect(observed).toBe(refusal);
            expect(authorityReadCount).toBe(2);
            expect(countPendingAutomergeStorageWrites()).toBe(0);
        } finally {
            transaction.abort();
        }
    });

    it('rebases a newer pending owner over authority that refused an older owner', () => {
        type State = { left: number; right: number };
        type Operation = { field: keyof State; expected: number; replacement: number };
        const refusal = new AutomergeStorageWriteConflictError('state changed');
        const { doc, port } = createTestPort({ initialDoc: { state: { left: 0, right: 0 } } });
        configureAutomergeStoragePort(port);
        const replay = (authority: State, operations: readonly Operation[]): State | null => {
            const result = { ...authority };
            for (const operation of operations) {
                if (result[operation.field] !== operation.expected) {
                    return null;
                }
                result[operation.field] = operation.replacement;
            }
            return result;
        };
        const storage = createAutomergeStorage<State, readonly Operation[]>('root', 'state', {
            writeMetadata: {
                captureMode: 'values',
                capture: ({ beforeValue, nextValue }) => {
                    if (!beforeValue || !nextValue) {
                        return null;
                    }
                    return (Object.keys(nextValue) as (keyof State)[])
                        .filter((field) => beforeValue[field] !== nextValue[field])
                        .map((field) => ({
                            field,
                            expected: beforeValue[field],
                            replacement: nextValue[field],
                        }));
                },
                reduce: ({ current, captured }) => (current ? [...current, ...captured] : [...captured]),
            },
            rebasePending: ({ hydratedValue, metadata, pendingValue }) => {
                if (!metadata) {
                    return pendingValue;
                }
                return replay(hydratedValue, metadata) ?? hydratedValue;
            },
            mutateCrdtWithMetadata: ({ authorityValue, metadata, reconcile, value }) => {
                if (!authorityValue || !metadata) {
                    reconcile(value, authorityValue);
                    return;
                }
                const replayed = replay(authorityValue, metadata);
                if (!replayed) {
                    throw refusal;
                }
                reconcile(replayed, authorityValue);
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ left: 1, right: 0 });
        });
        storage.set({ left: 1, right: 1 });
        const successorFrame = requestAnimationFrameMock.mock.calls[1]?.[0];
        doc.state = { left: 2, right: 0 };

        expect(() => transaction.commit()).toThrow(refusal);
        transaction.abort();
        const visibleAfterRefusal = structuredClone(storage.get());
        const pendingAfterRefusal = countPendingAutomergeStorageWrites();
        successorFrame?.(0);
        const persisted = structuredClone(doc.state);
        const pendingAfterSuccessor = countPendingAutomergeStorageWrites();
        if (pendingAfterRefusal !== 1 || pendingAfterSuccessor !== 0 || !successorFrame) {
            configureAutomergeStoragePort(null);
            flushAutomergeStorageWrites();
        }

        expect(successorFrame).toBeTypeOf('function');
        expect(pendingAfterRefusal).toBe(1);
        expect(visibleAfterRefusal).toEqual({ left: 2, right: 1 });
        expect(pendingAfterSuccessor).toBe(0);
        expect(persisted).toEqual({ left: 2, right: 1 });
        expect(storage.get()).toEqual({ left: 2, right: 1 });
    });

    it('preserves semantic messages across ordinary action scopes', () => {
        let semanticMessage: string | undefined = 'First action';
        const { doc, mutations, port } = createTestPort({
            getSemanticMessage: () => semanticMessage,
        });
        configureAutomergeStoragePort(port);
        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');

        const firstTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.set({ imported: true });
        });
        firstTransaction.commit();
        semanticMessage = 'Second action';
        const secondTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            midiStorage.set({ imported: true });
        });
        secondTransaction.commit();

        flushAutomergeStorageWrites();

        expect(mutations).toEqual([
            { docId: 'root', message: 'First action', snapshotTransaction: undefined },
            { docId: 'root', message: 'Second action', snapshotTransaction: undefined },
        ]);
        expect(doc).toEqual({
            tracks: { imported: true },
            midi: { imported: true },
        });
    });

    it('flushes only the action owner whose animation frame fired', () => {
        const snapshotTransaction = {};
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');

        const arrangementTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.set({ imported: true });
        });
        const midiTransaction = runWithAutomergeStorageTransaction(snapshotTransaction, () => {
            midiStorage.set({ imported: true });
        });

        const arrangementFrame = requestAnimationFrameMock.mock.calls[0]?.[0];
        arrangementFrame?.(100);

        expect(mutations).toEqual([]);
        arrangementTransaction.commit();
        expect(mutations).toEqual([{ docId: 'root', message: undefined, snapshotTransaction: undefined }]);
        expect(doc.tracks).toEqual({ imported: true });
        expect(doc.midi).toBeUndefined();

        midiTransaction.commit();
        expect(doc.midi).toEqual({ imported: true });
    });

    it('keeps newly scheduled unscoped adapter writes in separate owner groups', () => {
        let semanticMessage: string | undefined = 'Arrangement direct write';
        const { doc, mutations, port } = createTestPort({
            getSemanticMessage: () => semanticMessage,
        });
        configureAutomergeStoragePort(port);
        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');

        arrangementStorage.set({ imported: true });
        semanticMessage = 'MIDI direct write';
        midiStorage.set({ imported: true });

        flushAutomergeStorageWrites();

        expect(mutations).toEqual([
            { docId: 'root', message: 'Arrangement direct write', snapshotTransaction: undefined },
            { docId: 'root', message: 'MIDI direct write', snapshotTransaction: undefined },
        ]);
        expect(doc).toEqual({
            tracks: { imported: true },
            midi: { imported: true },
        });
    });

    it('commits none of an action group when one key cannot be prepared', () => {
        const { doc, mutations, port } = createTestPort();
        configureAutomergeStoragePort(port);
        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi', {
            toCrdt: () => {
                throw new Error('MIDI preparation failed');
            },
        });

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.set({ imported: true });
            midiStorage.set({ imported: true });
        });

        expect(() => transaction.commit()).toThrow('MIDI preparation failed');
        expect(mutations).toEqual([]);
        expect(doc).toEqual({});
    });

    it('keeps same-action keys intact while surfacing ambiguous commit durability', () => {
        const doc: TestDoc = {
            tracks: { imported: true },
            midi: { imported: true },
        };
        const port: TestPort = {
            getDoc: () => doc,
            getSemanticMessage: () => 'Clear import',
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                const candidate = { ...doc };
                changeFn(candidate);
                if (!Object.hasOwn(candidate, 'tracks') && !Object.hasOwn(candidate, 'midi')) {
                    throw new Error('Clear commit failed');
                }
                for (const key of Object.keys(doc)) {
                    delete doc[key];
                }
                Object.assign(doc, candidate);
            },
        };
        configureAutomergeStoragePort(port);
        const arrangementStorage = createAutomergeStorage<TestDoc>('root', 'tracks');
        const midiStorage = createAutomergeStorage<TestDoc>('root', 'midi');

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            arrangementStorage.clear();
            midiStorage.clear();
        });

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
        expect(doc).toEqual({
            tracks: { imported: true },
            midi: { imported: true },
        });
    });

    it('freezes every selected write before an earlier preparation authors its successor', () => {
        const { doc, mutations, port } = createTestPort({
            initialDoc: { first: { count: 0 }, second: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        let secondStorage: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
        let authorSuccessor = false;
        const firstStorage = createAutomergeStorage<{ count: number }>('root', 'first', {
            toCrdt: (value) => {
                if (authorSuccessor) {
                    authorSuccessor = false;
                    secondStorage.set({ count: 2 });
                }
                return value;
            },
        });
        secondStorage = createAutomergeStorage<{ count: number }>('root', 'second');
        expect(firstStorage.hydrate?.()).toBe(true);
        expect(secondStorage.hydrate?.()).toBe(true);
        firstStorage.set({ count: 1 });
        secondStorage.set({ count: 1 });
        authorSuccessor = true;

        flushAutomergeStorageWrites();

        expect(doc).toEqual({ first: { count: 1 }, second: { count: 1 } });
        expect(secondStorage.get()).toEqual({ count: 2 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        expect(mutations).toHaveLength(2);

        flushAutomergeStorageWrites();
        expect(doc.second).toEqual({ count: 2 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it.each([false, true])(
        'keeps an unscoped successor authored during preparation separate (nested flush: %s)',
        (nestedFlush) => {
            const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
            configureAutomergeStoragePort(port);
            let authorSuccessor = false;
            const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                toCrdt: (value) => {
                    if (authorSuccessor) {
                        authorSuccessor = false;
                        storage.set({ count: 2 });
                        if (nestedFlush) {
                            flushAutomergeStorageWrites();
                        }
                    }
                    return value;
                },
            });
            expect(storage.hydrate?.()).toBe(true);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            authorSuccessor = true;

            transaction.commit();

            expect(doc.state).toEqual({ count: 1 });
            expect(storage.get()).toEqual({ count: nestedFlush ? 1 : 2 });
            expect(mutations).toHaveLength(nestedFlush ? 2 : 1);
            expect(countPendingAutomergeStorageWrites()).toBe(nestedFlush ? 0 : 1);

            flushAutomergeStorageWrites();
            expect(doc.state).toEqual({ count: nestedFlush ? 1 : 2 });
            expect(storage.get()).toEqual({ count: nestedFlush ? 1 : 2 });
            expect(mutations).toHaveLength(2);
            expect(countPendingAutomergeStorageWrites()).toBe(0);
        }
    );

    it('freezes a later selected mutation before an earlier preparation changes its visible projection', () => {
        const { doc, port } = createTestPort({
            initialDoc: { first: { count: 0 }, second: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        let secondStorage: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
        let projectDuringPreparation = false;
        const firstStorage = createAutomergeStorage<{ count: number }>('root', 'first', {
            toCrdt: (value) => {
                if (projectDuringPreparation) {
                    projectDuringPreparation = false;
                    secondStorage.setProjected?.({ count: 2 });
                }
                return value;
            },
        });
        secondStorage = createAutomergeStorage<{ count: number }>('root', 'second');
        expect(firstStorage.hydrate?.()).toBe(true);
        expect(secondStorage.hydrate?.()).toBe(true);
        firstStorage.set({ count: 1 });
        secondStorage.set({ count: 1 });
        projectDuringPreparation = true;

        flushAutomergeStorageWrites();

        expect(doc).toEqual({ first: { count: 1 }, second: { count: 1 } });
        expect(secondStorage.get()).toEqual({ count: 1 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('invalidates a selected execution when projection authority resets during preparation', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        let resetDuringPreparation = false;
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: -1 }),
            toCrdt: (value) => {
                if (resetDuringPreparation) {
                    resetDuringPreparation = false;
                    resetAutomergeStorageProjections('root');
                }
                return value;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 1 });
        });
        resetDuringPreparation = true;

        transaction.commit();

        expect(doc.state).toEqual({ count: 0 });
        expect(storage.get()).toEqual({ count: -1 });
        expect(mutations).toEqual([]);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it.each(['getDoc', 'validator'] as const)(
        'reports a trailing %s failure as committed after an earlier document publishes',
        (failureSource) => {
            const documents = new Map<string, TestDoc>([
                ['document-a', { state: { count: 0 } }],
                ['document-b', { state: { count: 0 } }],
            ]);
            let mutationCount = 0;
            configureAutomergeStoragePort({
                getDoc: (docId) => {
                    if (docId === 'document-b' && failureSource === 'getDoc') {
                        throw new Error('trailing getDoc failed');
                    }
                    return documents.get(docId);
                },
                getSemanticMessage: () => undefined,
                hasDoc: (docId) => documents.has(docId),
                mutateDoc: ({ docId, changeFn }) => {
                    const candidate = structuredClone(documents.get(docId) ?? {});
                    changeFn(candidate);
                    documents.set(docId, candidate);
                    mutationCount += 1;
                },
            });
            const storage = createAutomergeStorage<{ count: number }>('document-a', 'state');
            expect(storage.hydrate?.()).toBe(true);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ count: 1 });
            });
            transaction.validateDocument('document-b', () => {
                if (failureSource === 'validator') {
                    throw new Error('trailing validator failed');
                }
                return null;
            });

            expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
            expect(documents.get('document-a')).toEqual({ state: { count: 1 } });
            expect(storage.get()).toEqual({ count: 1 });
            expect(mutationCount).toBe(1);
            expect(countPendingAutomergeStorageWrites()).toBe(0);
            expect(() => transaction.scope(() => storage.set({ count: 2 }))).toThrow(/committed/);
        }
    );

    it('reads the document again before each terminal when the first projection commits a newer second slot', () => {
        const { doc, mutations, port } = createTestPort({
            initialDoc: { first: { count: 0 }, second: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        const firstStorage = createAutomergeStorage<{ count: number }>('root', 'first');
        const secondStorage = createAutomergeStorage<{ count: number }>('root', 'second');
        expect(firstStorage.hydrate?.()).toBe(true);
        expect(secondStorage.hydrate?.()).toBe(true);
        let publishNewerSecond = false;
        createStore({
            storage: firstStorage,
            sanitize: (value) => {
                if (publishNewerSecond && readCount(value) === 1) {
                    publishNewerSecond = false;
                    const nested = runWithAutomergeStorageTransaction(undefined, () => {
                        secondStorage.set({ count: 2 });
                    });
                    nested.commit();
                }
                return sanitizeCount(value);
            },
        });
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            firstStorage.set({ count: 1 });
            secondStorage.set({ count: 1 });
        });
        publishNewerSecond = true;

        transaction.commit();

        expect(doc).toEqual({ first: { count: 1 }, second: { count: 2 } });
        expect(secondStorage.get()).toEqual({ count: 2 });
        expect(mutations).toHaveLength(2);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('lets projection reset invalidate a committed execution before its terminal can reinstall stale cache', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: -1 }),
        });
        expect(storage.hydrate?.()).toBe(true);
        let resetDuringProjection = false;
        createStore({
            storage,
            sanitize: (value) => {
                if (resetDuringProjection && readCount(value) === 1) {
                    resetDuringProjection = false;
                    resetAutomergeStorageProjections('root');
                }
                return sanitizeCount(value);
            },
        });
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
        resetDuringProjection = true;

        transaction.commit();

        expect(doc.state).toEqual({ count: 1 });
        expect(storage.get()).toEqual({ count: -1 });
        expect(mutations).toHaveLength(1);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('settles a published write and reports committed when its terminal local projection throws', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const projectionFailure = new Error('terminal projection failed');
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            projectCommittedLocalState: () => {
                throw projectionFailure;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
        expect(doc.state).toEqual({ count: 1 });
        expect(mutations).toHaveLength(1);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(mutations).toHaveLength(1);
        expect(() => transaction.scope(() => storage.set({ count: 2 }))).toThrow(/committed/);
    });

    it('continues remaining committed terminals when one fresh document read throws', () => {
        const doc: TestDoc = { first: { count: 0 }, second: { count: 0 } };
        let failNextRead = false;
        let mutationCount = 0;
        configureAutomergeStoragePort({
            getDoc: () => {
                if (failNextRead) {
                    failNextRead = false;
                    throw new Error('terminal document read failed');
                }
                return doc;
            },
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutationCount += 1;
                failNextRead = true;
            },
        });
        const firstStorage = createAutomergeStorage<{ count: number }>('root', 'first');
        const secondStorage = createAutomergeStorage<{ count: number }>('root', 'second');
        expect(firstStorage.hydrate?.()).toBe(true);
        expect(secondStorage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            firstStorage.set({ count: 1 });
            secondStorage.set({ count: 1 });
        });

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
        expect(doc).toEqual({ first: { count: 1 }, second: { count: 1 } });
        expect(firstStorage.get()).toEqual({ count: 0 });
        expect(secondStorage.get()).toEqual({ count: 1 });
        expect(mutationCount).toBe(1);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(mutationCount).toBe(1);
    });

    it('preserves same-slot authority committed by a terminal local-state callback', () => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        let publishNested = false;
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            projectCommittedLocalState: ({ authorityValue }) => {
                if (publishNested) {
                    publishNested = false;
                    const nested = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
                    nested.commit();
                }
                return authorityValue;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const outer = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
        publishNested = true;

        outer.commit();

        expect(doc.state).toEqual({ count: 2 });
        expect(storage.get()).toEqual({ count: 2 });
        expect(mutations).toHaveLength(2);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('does not stamp stale hydrate metadata after pending rebase resets projection authority', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        let resetDuringRebase = false;
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: -1 }),
            rebasePending: ({ pendingValue }) => {
                if (resetDuringRebase) {
                    resetDuringRebase = false;
                    resetAutomergeStorageProjections('root');
                }
                return pendingValue;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
        doc.state = { count: 2 };
        resetDuringRebase = true;

        expect(storage.hydrate?.()).toBe(false);
        expect(storage.get()).toEqual({ count: -1 });

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 2 });
        expect(doc.state).toEqual({ count: 2 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        transaction.abort();
    });

    it('projects current document authority after publication throws', () => {
        const doc: TestDoc = { state: { count: 0 } };
        let mutationCount = 0;
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                mutationCount += 1;
                doc.state = { count: 2 };
                throw new Error('publication receipt failed');
            },
        });
        const storage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);

        const freshStorage = createAutomergeStorage<{ count: number }>('root', 'state');
        expect(freshStorage.hydrate?.()).toBe(true);
        expect(doc.state).toEqual({ count: 2 });
        expect(storage.get()).toEqual({ count: 2 });
        expect(freshStorage.get()).toEqual({ count: 2 });
        expect(mutationCount).toBe(1);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(mutationCount).toBe(1);
    });

    it('keeps a clear committed by a listener after the outer publication', () => {
        const doc: TestDoc = { state: { count: 0 } };
        let afterPublication: (() => void) | undefined;
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(doc);
                const listener = afterPublication;
                afterPublication = undefined;
                listener?.();
            },
        });
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: -1 }),
        });
        expect(storage.hydrate?.()).toBe(true);
        const outer = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
        afterPublication = () => {
            const clearing = runWithAutomergeStorageTransaction(undefined, () => storage.clear());
            clearing.commit();
        };

        outer.commit();

        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toBeNull();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('keeps the outer value when a nested clear lands during its preparation', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        let clearDuringPreparation = false;
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: -1 }),
            toCrdt: (value) => {
                if (clearDuringPreparation) {
                    clearDuringPreparation = false;
                    const clearing = runWithAutomergeStorageTransaction(undefined, () => storage.clear());
                    clearing.commit();
                }
                return value;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const outer = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
        clearDuringPreparation = true;

        outer.commit();

        expect(doc.state).toEqual({ count: 1 });
        expect(storage.get()).toEqual({ count: 1 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('isolates default metadata capture from both the cached preimage and the requested value', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { nested: { count: 0 } } } });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ nested: { count: number } }, { operation: string }>('root', 'state', {
            writeMetadata: {
                captureMode: 'values',
                capture: ({ beforeValue, nextValue, operation }) => {
                    expect(beforeValue).toEqual({ nested: { count: 0 } });
                    expect(nextValue).toEqual({ nested: { count: 1 } });
                    if (beforeValue && nextValue) {
                        beforeValue.nested.count = 90;
                        nextValue.nested.count = 91;
                    }
                    return { operation };
                },
                reduce: ({ captured }) => captured,
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const beforeValue = storage.get();
        const nextValue = { nested: { count: 1 } };

        storage.set(nextValue);
        flushAutomergeStorageWrites();

        expect(beforeValue).toEqual({ nested: { count: 0 } });
        expect(nextValue).toEqual({ nested: { count: 1 } });
        expect(storage.get()).toEqual(nextValue);
        expect(doc.state).toEqual(nextValue);
    });

    it('captures only operations by explicit opt-in and freezes reduced metadata before ordinary reconcile and clear', () => {
        type Metadata = { steps: Array<{ operation: 'set' | 'clear' }> };
        const row = { id: 'row-1', count: 0 };
        const state = { rows: [row] };
        const { doc, port } = createTestPort({ initialDoc: { state } });
        configureAutomergeStoragePort(port);
        const captured: Metadata[] = [];
        const observed: Array<{ key: string; metadata: Metadata | null }> = [];
        const storage = createAutomergeStorage<typeof state, Metadata>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: (input) => {
                    expect(Object.keys(input)).toEqual(['operation']);
                    const metadata = { steps: [{ operation: input.operation }] };
                    captured.push(metadata);
                    return metadata;
                },
                reduce: ({ current, captured: next }) => {
                    expect(Object.isFrozen(current?.steps)).toBe(true);
                    expect(Object.isFrozen(next.steps[0])).toBe(true);
                    const previousSteps = current?.steps ?? [];
                    return { steps: [...previousSteps, ...next.steps] };
                },
            },
            validateBeforeMutation: ({ doc: authority, key, metadata }) => {
                expect(authority[key]).toBe(state);
                expect(Object.isFrozen(metadata)).toBe(true);
                expect(Object.isFrozen(metadata?.steps)).toBe(true);
                expect(Object.isFrozen(metadata?.steps[0])).toBe(true);
                observed.push({ key, metadata: structuredClone(metadata) });
            },
        });
        expect(storage.hydrate?.()).toBe(true);

        storage.set({ rows: [{ id: 'row-1', count: 1 }] });
        storage.set({ rows: [{ id: 'row-1', count: 2 }] });
        for (const metadata of captured) {
            metadata.steps.length = 0;
        }
        flushAutomergeStorageWrites();

        expect(observed).toEqual([{ key: 'state', metadata: { steps: [{ operation: 'set' }, { operation: 'set' }] } }]);
        expect(doc.state).toBe(state);
        expect(state.rows[0]).toBe(row);
        expect(row.count).toBe(2);

        storage.clear();
        flushAutomergeStorageWrites();

        expect(observed.at(-1)).toEqual({ key: 'state', metadata: { steps: [{ operation: 'clear' }] } });
        expect(Object.hasOwn(doc, 'state')).toBe(false);
    });

    it.each([
        { operation: 'set', capture: false },
        { operation: 'clear', capture: false },
        { operation: 'set', capture: true },
        { operation: 'clear', capture: true },
    ])('refuses a $operation before ordinary mutation with metadata capture $capture', ({ operation, capture }) => {
        const { doc, mutations, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const refusal = new AutomergeStorageWriteConflictError('Raw authority refused');
        const capturedMetadata = capture ? { refuse: true } : null;
        const storage = createAutomergeStorage<{ count: number }, { refuse: boolean }>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: () => capturedMetadata,
                reduce: ({ captured }) => captured,
            },
            validateBeforeMutation: ({ doc: authority, key, metadata }) => {
                expect(authority[key]).toEqual({ count: 0 });
                expect(metadata).toEqual(capturedMetadata);
                if (metadata) {
                    expect(Object.isFrozen(metadata)).toBe(true);
                }
                throw refusal;
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            if (operation === 'clear') {
                storage.clear();
                return;
            }
            storage.set({ count: 1 });
        });

        expect(() => transaction.commit()).toThrow(refusal);

        expect(doc.state).toEqual({ count: 0 });
        expect(storage.get()).toEqual({ count: 0 });
        expect(mutations).toEqual([]);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('validates before custom metadata decoding and preserves the custom value transformation', () => {
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const calls: string[] = [];
        const storage = createAutomergeStorage<{ count: number }, { delta: number }>('root', 'state', {
            fromCrdt: (value) => {
                calls.push('decode');
                return value;
            },
            writeMetadata: {
                captureMode: 'operation',
                capture: () => ({ delta: 2 }),
                reduce: ({ captured }) => captured,
            },
            validateBeforeMutation: ({ metadata }) => {
                expect(Object.isFrozen(metadata)).toBe(true);
                calls.push('validate');
            },
            mutateCrdtWithMetadata: ({ authorityValue, baseValue, metadata, reconcile, value }) => {
                calls.push('mutate');
                expect(authorityValue).toEqual({ count: 0 });
                reconcile(value && { count: value.count + (metadata?.delta ?? 0) }, baseValue);
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        calls.length = 0;

        storage.set({ count: 1 });
        flushAutomergeStorageWrites();

        expect(calls.slice(0, 3)).toEqual(['validate', 'decode', 'mutate']);
        expect(doc.state).toEqual({ count: 3 });
    });

    it('freezes owner metadata captured before hydration and passes it to rebase and mutation', () => {
        type Metadata = { steps: Array<{ before: number | null; next: number | null }> };
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 0 } } });
        configureAutomergeStoragePort(port);
        const rebasedMetadata: Metadata[] = [];
        const mutatedMetadata: Metadata[] = [];
        const storage = createAutomergeStorage<{ count: number }, Metadata>('root', 'state', {
            writeMetadata: {
                captureMode: 'values',
                capture: ({ beforeValue, nextValue }) => ({
                    steps: [{ before: beforeValue?.count ?? null, next: nextValue?.count ?? null }],
                }),
                reduce: ({ current, captured }) => ({
                    steps: (current?.steps ?? []).concat(captured.steps),
                }),
            },
            rebasePending: ({ hydratedValue, metadata }) => {
                expect(Object.isFrozen(metadata)).toBe(true);
                expect(Object.isFrozen(metadata?.steps)).toBe(true);
                rebasedMetadata.push(structuredClone(metadata!));
                return { count: metadata?.steps.at(-1)?.next ?? hydratedValue.count };
            },
            mutateCrdtWithMetadata: ({ baseValue, metadata, reconcile, value }) => {
                expect(Object.isFrozen(metadata)).toBe(true);
                expect(Object.isFrozen(metadata?.steps)).toBe(true);
                mutatedMetadata.push(structuredClone(metadata!));
                reconcile(value, baseValue);
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
        doc.state = { count: 2 };

        expect(storage.hydrate?.()).toBe(true);
        transaction.commit();

        const expected = { steps: [{ before: 0, next: 1 }] };
        expect(rebasedMetadata).toEqual([expected]);
        expect(mutatedMetadata).toEqual([expected]);
        expect(doc.state).toEqual({ count: 1 });
    });

    it('lets an opted-in mutation hook process a clear with its captured preimage', () => {
        type Metadata = { before: number | null; next: number | null };
        const { doc, port } = createTestPort({ initialDoc: { state: { count: 4 } } });
        configureAutomergeStoragePort(port);
        const observed: Array<{ metadata: Metadata | null; value: { count: number } | null }> = [];
        const storage = createAutomergeStorage<{ count: number }, Metadata>('root', 'state', {
            writeMetadata: {
                captureMode: 'values',
                capture: ({ beforeValue, nextValue }) => ({
                    before: beforeValue?.count ?? null,
                    next: nextValue?.count ?? null,
                }),
                reduce: ({ captured }) => captured,
            },
            mutateCrdtWithMetadata: ({ baseValue, metadata, reconcile, value }) => {
                observed.push({ metadata: structuredClone(metadata), value });
                reconcile(value, baseValue);
            },
        });
        expect(storage.hydrate?.()).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => storage.clear());

        transaction.commit();

        expect(observed).toEqual([{ metadata: { before: 4, next: null }, value: null }]);
        expect(Object.hasOwn(doc, 'state')).toBe(false);
    });

    it.each(['values', 'operation'] as const)(
        'captures one-shot %s metadata before semantic-message callbacks can author another write',
        (captureMode) => {
            type Metadata = { intent: string | null };
            let activeIntent: string | null = 'outer-intent';
            let semanticCallbackRan = false;
            let nestedStorage: ReturnType<typeof createAutomergeStorage<{ count: number }, Metadata>>;
            const observed: Array<{ key: string; metadata: Metadata | null }> = [];
            const { port } = createTestPort({ initialDoc: { outer: { count: 0 }, nested: { count: 0 } } });
            configureAutomergeStoragePort({
                ...port,
                getSemanticMessage: () => {
                    if (!semanticCallbackRan) {
                        semanticCallbackRan = true;
                        nestedStorage.set({ count: 1 });
                    }
                    return undefined;
                },
            });
            const options = {
                writeMetadata: {
                    captureMode,
                    capture: () => {
                        const intent = activeIntent;
                        activeIntent = null;
                        return { intent };
                    },
                    reduce: ({ captured }: { captured: Metadata }) => captured,
                },
                mutateCrdtWithMetadata: ({
                    baseValue,
                    key,
                    metadata,
                    reconcile,
                    value,
                }: {
                    baseValue: Partial<{ count: number }> | null;
                    key: string;
                    metadata: Metadata | null;
                    reconcile(value: { count: number } | null, baseValue: Partial<{ count: number }> | null): void;
                    value: { count: number } | null;
                }) => {
                    observed.push({ key, metadata: structuredClone(metadata) });
                    reconcile(value, baseValue);
                },
            };
            const outerStorage = createAutomergeStorage<{ count: number }, Metadata>('root', 'outer', options);
            nestedStorage = createAutomergeStorage<{ count: number }, Metadata>('root', 'nested', options);
            expect(outerStorage.hydrate?.()).toBe(true);
            expect(nestedStorage.hydrate?.()).toBe(true);

            outerStorage.set({ count: 1 });
            flushAutomergeStorageWrites();

            expect(semanticCallbackRan).toBe(true);
            expect(observed).toEqual([
                { key: 'nested', metadata: { intent: null } },
                { key: 'outer', metadata: { intent: 'outer-intent' } },
            ]);
        }
    );

    it('releases a superseded unscoped pending write matching hydrateMissing default on absent-slot hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 9 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.set({ count: 0 });
        delete doc.state;

        storage.hydrate?.();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();

        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toEqual({ count: 0 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        const aborted = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 5 });
        });
        aborted.abort();
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('releases unscopedCommitOwner on absent-slot hydrate so a subsequent write preserves fields matching the deleted slot', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 2 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ a: number; b: number }>('root', 'state', {
            hydrateMissing: () => ({ a: 0, b: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.set({ a: 10, b: 2 });
        delete doc.state;

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ a: 0, b: 0 });

        storage.set({ a: 1, b: 2 });
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ a: 1, b: 2 });
        expect(storage.get()).toEqual({ a: 1, b: 2 });
    });

    it('advances supersession revision for a claimed unscoped pending matching hydrateMissing default during re-entrant absent-slot hydrate', () => {
        const docs = new Map<string, TestDoc>([
            ['other', { state: { count: 0 } }],
            ['root', { state: { count: 9 } }],
        ]);
        let triggeredHydrate = false;
        let storage: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
        const port: TestPort = {
            getDoc: (docId) => docs.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                changeFn(doc);
                if (docId === 'other' && !triggeredHydrate) {
                    triggeredHydrate = true;
                    delete docs.get('root')!.state;
                    storage.hydrate?.();
                }
            },
        };
        configureAutomergeStoragePort(port);

        const otherStorage = createAutomergeStorage<{ count: number }>('other', 'state');
        storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(otherStorage.hydrate?.()).toBe(true);
        expect(storage.hydrate?.()).toBe(true);

        otherStorage.set({ count: 1 });
        storage.set({ count: 0 });
        flushAutomergeStorageWrites();

        expect(triggeredHydrate).toBe(true);
        expect(Object.hasOwn(docs.get('root')!, 'state')).toBe(false);
        expect(storage.get()).toEqual({ count: 0 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('updates absent-slot baseline when a claimed scoped pending matches hydrateMissing default during re-entrant hydrate', () => {
        const docs = new Map<string, TestDoc>([
            ['other', { state: { count: 0 } }],
            ['root', { state: { count: 9 } }],
        ]);
        let triggeredHydrate = false;
        let storage: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
        const port: TestPort = {
            getDoc: (docId) => docs.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                changeFn(doc);
                if (docId === 'other' && !triggeredHydrate) {
                    triggeredHydrate = true;
                    delete docs.get('root')!.state;
                    storage.hydrate?.();
                }
            },
            mutateDocValidated: ({ docId, changeFn, validateDocument, onPublished }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                const candidate = structuredClone(doc);
                changeFn(candidate);
                validateDocument(candidate);
                docs.set(docId, candidate);
                onPublished?.();
            },
        };
        configureAutomergeStoragePort(port);

        const otherStorage = createAutomergeStorage<{ count: number }>('other', 'state');
        storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(otherStorage.hydrate?.()).toBe(true);
        expect(storage.hydrate?.()).toBe(true);

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            otherStorage.set({ count: 1 });
            storage.set({ count: 0 });
        });
        transaction.validateDocument('root', () => 'rejected');

        expect(() => transaction.commit()).toThrow(AutomergeStorageTransactionCommittedError);
        transaction.abort();

        expect(triggeredHydrate).toBe(true);
        expect(Object.hasOwn(docs.get('root')!, 'state')).toBe(false);
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('clears lastHydratedJson on absent-slot early return so recreating the slot with the same JSON re-hydrates', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);
        delete doc.state;
        expect(storage.hydrate?.()).toBe(false);

        storage.set({ count: 5 });
        doc.state = { count: 0 };

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 5 });
    });

    it('releases an unscoped clear pending write on absent-slot hydrate so flush does not delete a recreated slot (default hydrateMissing)', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 9 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.clear();
        expect(storage.get()).toBeNull();
        delete doc.state;

        expect(storage.hydrate?.()).toBe(true);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(storage.get()).toEqual({ count: 0 });

        doc.state = { count: 9 };
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ count: 9 });
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 9 });
    });

    it('releases an unscoped clear pending write on absent-slot hydrate even when hydrateMissing returns null', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 9 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number } | null>('root', 'state', {
            hydrateMissing: () => null,
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.clear();
        expect(storage.get()).toBeNull();
        delete doc.state;

        storage.hydrate?.();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(storage.get()).toBeNull();

        doc.state = { count: 9 };
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ count: 9 });
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 9 });
    });

    it('releases an unscoped clear queued over a committed null baseline on absent-slot hydrate so flush does not delete a recreated slot', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 9 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number } | null>('root', 'state', {
            hydrateMissing: () => null,
        });

        expect(storage.hydrate?.()).toBe(true);
        const committedClear = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        committedClear.commit();
        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toBeNull();

        storage.clear();
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        storage.hydrate?.();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(storage.get()).toBeNull();

        doc.state = { count: 9 };
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ count: 9 });
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 9 });
    });

    it('updates absent-slot baseline and preserves local runtime state when a scoped clear is open during absent-slot hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 9 } },
        });
        configureAutomergeStoragePort(port);
        type LocalState = { count: number; localTag: string };
        const storage = createAutomergeStorage<LocalState>('root', 'state', {
            toCrdt: ({ count }) => ({ count }),
            fromCrdt: (value) => ({ ...value, localTag: 'from-crdt' }),
            projectCommittedLocalState: ({ authorityValue, localValue }) => ({
                ...authorityValue,
                localTag: localValue.localTag,
            }),
            hydrateMissing: () => ({ count: 0, localTag: 'missing' }),
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.set({ count: 9, localTag: 'user-local' });
        flushAutomergeStorageWrites();
        expect(storage.get()).toEqual({ count: 9, localTag: 'user-local' });

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        delete doc.state;

        expect(storage.hydrate?.({ keepLocalRuntimeState: true })).toBe(true);
        expect(storage.get()).toBeNull();

        transaction.abort();
        expect(storage.get()).toEqual({ count: 0, localTag: 'user-local' });

        doc.state = { count: 9 };
        expect(storage.hydrate?.({ keepLocalRuntimeState: true })).toBe(true);
        expect(storage.get()).toEqual({ count: 9, localTag: 'user-local' });
    });

    it('keeps an unscoped writeMetadata pending write across absent-slot hydrate and flushes it with its metadata', () => {
        type Metadata = { intent: string };
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 9 } },
        });
        configureAutomergeStoragePort(port);
        const observed: Array<{ metadata: Metadata | null; value: { count: number } | null }> = [];
        const storage = createAutomergeStorage<{ count: number }, Metadata>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
            writeMetadata: {
                captureMode: 'operation',
                capture: () => ({ intent: 'keep-unscoped' }),
                reduce: ({ captured }) => captured,
            },
            mutateCrdtWithMetadata: ({ baseValue, metadata, reconcile, value }) => {
                observed.push({ metadata: structuredClone(metadata), value: structuredClone(value) });
                reconcile(value, baseValue);
            },
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.set({ count: 5 });
        delete doc.state;

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 5 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        flushAutomergeStorageWrites();

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc.state).toEqual({ count: 5 });
        expect(storage.get()).toEqual({ count: 5 });
        expect(observed).toEqual([{ metadata: { intent: 'keep-unscoped' }, value: { count: 5 } }]);
    });

    it('supersedes an unclaimed unscoped non-default set authored over an already-absent slot on absent-slot hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: { other: 1 },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        resetAutomergeStorageProjections('root');
        expect(storage.hydrate?.()).toBe(false);
        expect(storage.get()).toEqual({ count: 0 });
        expect(Object.hasOwn(doc, 'state')).toBe(false);

        storage.set({ count: 5 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        doc.other = 2;
        expect(storage.hydrate?.()).toBe(true);

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(storage.get()).toEqual({ count: 0 });

        flushAutomergeStorageWrites();

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(Object.hasOwn(doc, 'state')).toBe(false);
        expect(storage.get()).toEqual({ count: 0 });
    });

    it.each([
        { label: 'unscoped hydrateMissing default value', scoped: false, nextValue: { count: 0 } },
        { label: 'scoped non-default value', scoped: true, nextValue: { count: 5 } },
    ])(
        'preserves a $label authored over an already-absent slot across absent-slot hydrate',
        ({ scoped, nextValue }) => {
            const { doc, port } = createTestPort({
                initialDoc: { other: 1 },
            });
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                hydrateMissing: () => ({ count: 0 }),
            });

            resetAutomergeStorageProjections('root');
            expect(storage.hydrate?.()).toBe(false);
            expect(storage.get()).toEqual({ count: 0 });
            expect(Object.hasOwn(doc, 'state')).toBe(false);

            let tx: ReturnType<typeof runWithAutomergeStorageTransaction> | undefined;
            if (scoped) {
                tx = runWithAutomergeStorageTransaction(undefined, () => {
                    storage.set(nextValue);
                });
            } else {
                storage.set(nextValue);
            }
            expect(countPendingAutomergeStorageWrites()).toBe(1);

            doc.other = 2;
            storage.hydrate?.();

            expect(countPendingAutomergeStorageWrites()).toBe(1);
            expect(storage.get()).toEqual(nextValue);

            if (tx) {
                tx.commit();
            } else {
                flushAutomergeStorageWrites();
            }

            expect(countPendingAutomergeStorageWrites()).toBe(0);
            expect(doc.state).toEqual(nextValue);
            expect(storage.get()).toEqual(nextValue);
        }
    );

    it('preserves an unscoped default-matching set over a now-absent slot after deleting a present slot matching hydrateMissing and observing it via hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: { other: 1, state: { count: 0 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 0 });

        delete doc.state;
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(storage.hydrate?.()).toBe(false);
        expect(storage.get()).toEqual({ count: 0 });

        storage.set({ count: 0 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        doc.other = 2;
        storage.hydrate?.();

        expect(countPendingAutomergeStorageWrites()).toBe(1);
        expect(storage.get()).toEqual({ count: 0 });

        flushAutomergeStorageWrites();

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(Object.hasOwn(doc, 'state')).toBe(true);
        expect(doc.state).toEqual({ count: 0 });
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('clears deferred flag on a null baseline during absent-slot hydrate so subsequent default-matching unscoped sets survive hydrate', () => {
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        storage.clear();
        frameCallback?.(100);
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        const { doc, port } = createTestPort({
            initialDoc: { other: 1 },
        });
        configureAutomergeStoragePort(port);

        expect(storage.hydrate?.()).toBe(false);

        storage.set({ count: 0 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        doc.other = 2;
        storage.hydrate?.();

        expect(countPendingAutomergeStorageWrites()).toBe(1);
        expect(storage.get()).toEqual({ count: 0 });

        flushAutomergeStorageWrites();

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(Object.hasOwn(doc, 'state')).toBe(true);
        expect(doc.state).toEqual({ count: 0 });
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('keeps a claimed unscoped non-null set alive when absent-slot hydrate releases a re-entrant clear', () => {
        const docs = new Map<string, TestDoc>([
            ['other', { state: { count: 0 } }],
            ['root', {}],
        ]);
        let triggeredHydrate = false;
        let storage!: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
        configureAutomergeStoragePort({
            getDoc: (docId) => docs.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                changeFn(doc);
                if (docId === 'other' && !triggeredHydrate) {
                    triggeredHydrate = true;
                    storage.hydrate?.();
                }
            },
        });

        const otherStorage = createAutomergeStorage<{ count: number }>('other', 'state');
        storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(otherStorage.hydrate?.()).toBe(true);
        expect(storage.hydrate?.()).toBe(false);

        let clearedInProjector = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && value?.count === 0 && !clearedInProjector) {
                clearedInProjector = true;
                storage.clear();
            }
            return value;
        });

        otherStorage.set({ count: 1 });
        storage.set({ count: 5 });

        flushAutomergeStorageWrites();

        expect(triggeredHydrate).toBe(true);
        expect(clearedInProjector).toBe(true);
        expect(docs.get('root')?.state).toEqual({ count: 5 });
        expect(storage.get()).toEqual({ count: 5 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('rebases an unscoped writeMetadata pending write over a higher-revision commit and flushes with metadata intact', () => {
        type Metadata = { intent: string };
        type State = { a: number; b: number };
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 1 } },
        });
        configureAutomergeStoragePort(port);
        let currentIntent = 'tx';
        const rebased: Array<{
            baseValue: State | null;
            pendingValue: State | null;
            hydratedValue: State;
            metadata: Metadata | null;
        }> = [];
        const mutated: Array<{
            baseValue: Partial<State> | null;
            value: State | null;
            metadata: Metadata | null;
        }> = [];
        const storage = createAutomergeStorage<State, Metadata>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: () => ({ intent: currentIntent }),
                reduce: ({ captured }) => captured,
            },
            rebasePending: ({ baseValue, hydratedValue, metadata, pendingValue }) => {
                rebased.push({
                    baseValue: structuredClone(baseValue),
                    pendingValue: structuredClone(pendingValue),
                    hydratedValue: structuredClone(hydratedValue),
                    metadata: structuredClone(metadata),
                });
                return { a: pendingValue?.a ?? hydratedValue.a, b: hydratedValue.b };
            },
            mutateCrdtWithMetadata: ({ baseValue, metadata, reconcile, value }) => {
                mutated.push({
                    baseValue: structuredClone(baseValue),
                    value: structuredClone(value),
                    metadata: structuredClone(metadata),
                });
                reconcile(value, baseValue);
            },
        });

        expect(storage.hydrate?.()).toBe(true);
        currentIntent = 'tx-open';
        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 2 });
        });
        currentIntent = 'unscoped';
        storage.set({ a: 10, b: 2 });
        currentIntent = 'tx-update';
        tx.scope(() => {
            storage.set({ a: 1, b: 3 });
        });
        tx.commit();

        expect(countPendingAutomergeStorageWrites()).toBe(1);
        expect(rebased).toEqual([
            {
                baseValue: { a: 1, b: 2 },
                pendingValue: { a: 10, b: 2 },
                hydratedValue: { a: 1, b: 3 },
                metadata: { intent: 'unscoped' },
            },
        ]);
        expect(doc.state).toEqual({ a: 1, b: 3 });
        expect(storage.get()).toEqual({ a: 1, b: 3 });

        flushAutomergeStorageWrites();

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc.state).toEqual({ a: 10, b: 3 });
        expect(storage.get()).toEqual({ a: 10, b: 3 });
        expect(mutated).toEqual([
            {
                baseValue: { a: 1, b: 1 },
                value: { a: 1, b: 3 },
                metadata: { intent: 'tx-update' },
            },
            {
                baseValue: { a: 1, b: 3 },
                value: { a: 10, b: 3 },
                metadata: { intent: 'unscoped' },
            },
        ]);
    });

    it('reanchors baseValue of a pending clear across an interleaved commit before a subsequent set in the same transaction', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 1 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ a: number; b: number }>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);
        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        const peerTx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 2 });
        });
        peerTx.commit();

        expect(doc.state).toEqual({ a: 1, b: 2 });

        tx.scope(() => {
            storage.set({ a: 10, b: 1 });
        });
        tx.commit();

        expect(doc.state).toEqual({ a: 10, b: 1 });
        expect(storage.get()).toEqual({ a: 10, b: 1 });
    });

    it('reanchors baseValue of a pending clear across an interleaved hydrate when committing through mutateCrdtWithMetadata', () => {
        type State = { a: number; b: number };
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 1 } },
        });
        configureAutomergeStoragePort(port);
        const observed: Array<{ baseValue: Partial<State> | null; value: State | null }> = [];
        const storage = createAutomergeStorage<State, { intent: string }>('root', 'state', {
            writeMetadata: {
                captureMode: 'operation',
                capture: () => ({ intent: 'clear' }),
                reduce: ({ captured }) => captured,
            },
            mutateCrdtWithMetadata: ({ baseValue, reconcile, value }) => {
                observed.push({ baseValue: structuredClone(baseValue), value: structuredClone(value) });
                reconcile(value, baseValue);
            },
        });

        expect(storage.hydrate?.()).toBe(true);
        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.clear();
        });
        doc.state = { a: 1, b: 2 };
        expect(storage.hydrate?.()).toBe(true);

        tx.commit();

        expect(observed).toEqual([{ baseValue: { a: 1, b: 2 }, value: null }]);
        expect(Object.hasOwn(doc, 'state')).toBe(false);
    });

    it('preserves causal revision order in rebaseAdapterPendingWrites across present and absent branches during re-entrant writes', () => {
        type TestValue = { count: number };
        const makePending = (revision: number): RebaseablePendingWrite<TestValue, never> => ({
            baseDocumentPresence: { slot: { count: 1 } },
            baseValue: { count: 1 },
            flushBaseUnknown: false,
            metadata: null,
            revision,
            scoped: true,
            value: { count: 2 },
            write: { commitOwner: {} },
        });

        let presentNextRev = 10;
        let presentReentrantRevision: number | undefined;
        const presentPending = makePending(2);
        rebaseAdapterPendingWrites<TestValue, never>({
            key: 'state',
            activePendings: [presentPending],
            authority: {
                kind: 'present',
                authorityValue: { count: 99 },
                rawValueCount: 1,
                document: { state: { count: 99 } },
            },
            crdtEntityIdentity: undefined,
            hasReplayableFlush: true,
            toCrdt: undefined,
            sameDurableValue: (left, right) => Object.is(left, right),
            rebasePending: undefined,
            freezeMetadata: (metadata) => metadata,
            guardInboundValue: (value, purpose) => {
                if (purpose === 'visible' && presentReentrantRevision === undefined) {
                    presentReentrantRevision = ++presentNextRev;
                }
                return value;
            },
            projectLocalState: (authorityValue) => authorityValue,
            captureDocumentPresence: () => ({ slot: { count: 99 } }),
            allocateRevision: () => ++presentNextRev,
            trustProvenanceBaseOnReplay: false,
            shouldAdvanceRevision: () => true,
            isCurrentPending: (candidate, expectedRevision) => candidate.revision === expectedRevision,
        });

        expect(presentReentrantRevision).toBe(12);
        expect(presentPending.revision).toBe(11);
        expect(presentPending.revision).toBeLessThan(presentReentrantRevision!);

        let absentNextRev = 20;
        let absentReentrantRevision: number | undefined;
        const absentPendingA = makePending(2);
        const absentPendingB = makePending(3);
        const invalidatedAbsentPending = makePending(4);
        rebaseAdapterPendingWrites<TestValue, never>({
            key: 'state',
            activePendings: [absentPendingA, absentPendingB, invalidatedAbsentPending],
            authority: { kind: 'absent', fallbackBaseValue: { count: 0 } },
            crdtEntityIdentity: undefined,
            hasReplayableFlush: true,
            toCrdt: undefined,
            sameDurableValue: (left, right) => Object.is(left, right),
            rebasePending: undefined,
            freezeMetadata: (metadata) => metadata,
            guardInboundValue: (value) => value,
            projectLocalState: (authorityValue) => authorityValue,
            captureDocumentPresence: () => {
                if (absentReentrantRevision === undefined) {
                    absentReentrantRevision = ++absentNextRev;
                }
                if (invalidatedAbsentPending.revision === 4) {
                    invalidatedAbsentPending.revision = ++absentNextRev;
                }
                return { slot: undefined };
            },
            allocateRevision: () => ++absentNextRev,
            trustProvenanceBaseOnReplay: false,
            shouldAdvanceRevision: () => true,
            isCurrentPending: (candidate, expectedRevision) => candidate.revision === expectedRevision,
        });

        expect(absentReentrantRevision).toBe(24);
        expect(absentPendingA.revision).toBe(21);
        expect(absentPendingB.revision).toBe(22);
        expect(absentPendingA.revision).toBeLessThan(absentPendingB.revision);
        expect(absentPendingB.revision).toBeLessThan(absentReentrantRevision!);
        expect(invalidatedAbsentPending.revision).toBe(25);
        expect(invalidatedAbsentPending.baseValue).toEqual({ count: 1 });
    });

    it('keeps a re-entrant unscoped set visible and unabandoned when triggered during hydrate visible projection', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 0 });
        });

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && !injected) {
                injected = true;
                storage.set({ a: 1, b: 1, c: 7 });
            }
            return value;
        });

        doc.state = { a: 1, b: 99, c: 0 };
        expect(storage.hydrate?.()).toBe(true);
        expect(injected).toBe(true);
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        flushAutomergeStorageWrites();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc.state).toEqual({ a: 2, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });
    });

    it('rebases a same-owner re-entrant update triggered during hydrate visible projection', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 0 });
        });

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && !injected) {
                injected = true;
                tx1.scope(() => {
                    storage.set({ a: 2, b: 1, c: 7 });
                });
            }
            return value;
        });

        doc.state = { a: 1, b: 99, c: 0 };
        expect(storage.hydrate?.()).toBe(true);
        expect(injected).toBe(true);
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });
    });

    it('preserves causal order for an unscoped re-entrant set triggered via guardInboundValue during recordCommittedWrite rebase', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx0 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 1, c: 0 });
        });
        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 3, b: 1, c: 0 });
        });
        tx0.scope(() => {
            storage.set({ a: 1, b: 99, c: 0 });
        });
        tx1.scope(() => {
            storage.set({ a: 3, b: 1, c: 0 });
        });

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && value?.a === 3 && value.b === 99 && !injected) {
                injected = true;
                storage.set({ a: 1, b: 1, c: 7 });
            }
            return value;
        });

        tx0.commit();
        expect(injected).toBe(true);
        expect(doc.state).toEqual({ a: 1, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 3, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 3, b: 99, c: 7 });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        flushAutomergeStorageWrites();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc.state).toEqual({ a: 3, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 3, b: 99, c: 7 });
    });

    it('preserves causal order for a scoped re-entrant set triggered via projectCommittedLocalState during recordCommittedWrite rebase', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };

        let injected = false;
        let tx2: ReturnType<typeof runWithAutomergeStorageTransaction> | undefined;
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            projectCommittedLocalState: ({ authorityValue }) => {
                if (authorityValue.a === 3 && authorityValue.b === 99 && !injected) {
                    injected = true;
                    tx2 = runWithAutomergeStorageTransaction(undefined, () => {
                        storage.set({ a: 1, b: 1, c: 7 });
                    });
                }
                return authorityValue;
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx0 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 1, c: 0 });
        });
        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 3, b: 1, c: 0 });
        });
        tx0.scope(() => {
            storage.set({ a: 1, b: 99, c: 0 });
        });
        tx1.scope(() => {
            storage.set({ a: 3, b: 1, c: 0 });
        });

        tx0.commit();
        expect(injected).toBe(true);
        expect(tx2).toBeDefined();
        expect(doc.state).toEqual({ a: 1, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 3, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 3, b: 99, c: 7 });

        tx2!.commit();
        expect(doc.state).toEqual({ a: 3, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 3, b: 99, c: 7 });
    });

    it('preserves causal order for unscoped and scoped re-entrant storage.clear() triggered during recordCommittedWrite rebase', () => {
        for (const mode of ['unscoped', 'scoped'] as const) {
            const { doc, port } = createTestPort({
                initialDoc: {
                    state: { a: 1, b: 1, c: 0 },
                },
            });
            configureAutomergeStoragePort(port);
            type TestType = { a: number; b: number; c: number };
            const storage = createAutomergeStorage<TestType>('root', 'state');

            expect(storage.hydrate?.()).toBe(true);

            const tx0 = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ a: 1, b: 1, c: 0 });
            });
            const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ a: 3, b: 1, c: 0 });
            });
            tx0.scope(() => {
                storage.set({ a: 1, b: 99, c: 0 });
            });
            tx1.scope(() => {
                storage.set({ a: 3, b: 1, c: 0 });
            });

            let injected = false;
            let tx2: ReturnType<typeof runWithAutomergeStorageTransaction> | undefined;
            storage.registerInboundProjector?.(({ value, purpose }) => {
                if (purpose === 'visible' && value?.a === 3 && value.b === 99 && !injected) {
                    injected = true;
                    if (mode === 'scoped') {
                        tx2 = runWithAutomergeStorageTransaction(undefined, () => {
                            storage.clear();
                        });
                    } else {
                        storage.clear();
                    }
                }
                return value;
            });

            tx0.commit();
            expect(injected).toBe(true);
            expect(doc.state).toEqual({ a: 1, b: 99, c: 0 });
            expect(storage.get()).toBeNull();

            tx1.commit();
            expect(doc.state).toEqual({ a: 3, b: 99, c: 0 });
            expect(storage.get()).toBeNull();

            if (mode === 'scoped') {
                tx2!.commit();
            } else {
                flushAutomergeStorageWrites();
            }
            expect(Object.hasOwn(doc, 'state')).toBe(false);
            expect(storage.get()).toBeNull();
        }
    });

    it('rebases a re-entrant set triggered inside fromCrdt during recordCommittedWrite', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };

        let injected = false;
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            toCrdt: ({ a, b, c }) => ({ a, b, c }),
            fromCrdt: (value) => {
                if (value.b === 99 && !injected) {
                    injected = true;
                    storage.set({ a: 1, b: 1, c: 7 });
                }
                return value;
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx0 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 1, c: 0 });
        });
        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 3, b: 1, c: 0 });
        });
        tx0.scope(() => {
            storage.set({ a: 1, b: 99, c: 0 });
        });
        tx1.scope(() => {
            storage.set({ a: 3, b: 1, c: 0 });
        });

        tx0.commit();
        expect(injected).toBe(true);
        expect(doc.state).toEqual({ a: 1, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 1, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 3, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 3, b: 99, c: 7 });

        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ a: 3, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 3, b: 99, c: 7 });
    });

    it('rebases p1 when a second active pending p2 re-enters p1 owner during hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            rebasePending: ({ baseValue, pendingValue, hydratedValue }) => {
                if (pendingValue?.c === 7) {
                    return { ...hydratedValue, a: pendingValue.a, c: pendingValue.c };
                }
                return {
                    ...hydratedValue,
                    a: pendingValue?.a !== baseValue?.a ? pendingValue!.a : hydratedValue.a,
                    c: pendingValue?.c !== baseValue?.c ? pendingValue!.c : hydratedValue.c,
                };
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        // p1 (tx1) is first in activePendings; p2 (unscoped) is second.
        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 0 });
        });
        storage.set({ a: 2, b: 1, c: 5 });

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && value?.c === 5 && !injected) {
                injected = true;
                // Re-enter p1's owner while p2 is rebasing, after p1 already completed Pass 1.
                tx1.scope(() => {
                    storage.set({ a: 2, b: 1, c: 7 });
                });
            }
            return value;
        });

        doc.state = { a: 1, b: 99, c: 0 };
        expect(storage.hydrate?.()).toBe(true);
        expect(injected).toBe(true);
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });

        flushAutomergeStorageWrites();
        expect(doc.state).toEqual({ a: 1, b: 99, c: 5 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });
    });

    it('rebases scoped p1 when a second active pending p2 re-enters p1 owner during recordCommittedWrite', () => {
        const { doc, port } = createTestPort({
            initialDoc: {
                state: { a: 1, b: 1, c: 0 },
            },
        });
        configureAutomergeStoragePort(port);
        type TestType = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<TestType>('root', 'state', {
            rebasePending: ({ baseValue, pendingValue, hydratedValue }) => {
                if (pendingValue?.c === 7) {
                    return { ...hydratedValue, a: pendingValue.a, c: pendingValue.c };
                }
                return {
                    ...hydratedValue,
                    a: pendingValue?.a !== baseValue?.a ? pendingValue!.a : hydratedValue.a,
                    c: pendingValue?.c !== baseValue?.c ? pendingValue!.c : hydratedValue.c,
                };
            },
        });

        expect(storage.hydrate?.()).toBe(true);

        const tx0 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 99, c: 0 });
        });
        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 0 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 5 });
        });

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && value?.c === 5 && !injected) {
                injected = true;
                tx1.scope(() => {
                    storage.set({ a: 2, b: 1, c: 7 });
                });
            }
            return value;
        });

        tx0.commit();
        expect(injected).toBe(true);
        expect(doc.state).toEqual({ a: 1, b: 99, c: 0 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });

        tx2.commit();
        expect(doc.state).toEqual({ a: 1, b: 99, c: 5 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });

        tx1.commit();
        expect(doc.state).toEqual({ a: 2, b: 99, c: 7 });
        expect(storage.get()).toEqual({ a: 2, b: 99, c: 7 });
    });

    it('retains the reset baseline when projectCommittedLocalState resets projections during recordWriteConflictAuthority', () => {
        const doc: TestDoc = { state: { count: 1 } };
        let conflictNext = false;
        let resetOnConflict = false;
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                if (conflictNext) {
                    doc.state = { count: 9 };
                    throw new AutomergeStorageWriteConflictError('conflict');
                }
                changeFn(doc);
            },
        });
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
            preserveLocalRuntimeStateOnRecompute: true,
            projectCommittedLocalState: ({ authorityValue }) => {
                if (resetOnConflict && authorityValue.count === 9) {
                    resetOnConflict = false;
                    resetAutomergeStorageProjections('root');
                }
                return authorityValue;
            },
        });

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ count: 1 });

        const tx = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 2 });
        });
        conflictNext = true;
        resetOnConflict = true;

        expect(() => tx.commit()).toThrow(AutomergeStorageWriteConflictError);
        expect(storage.get()).toEqual({ count: 0 });
    });

    it('keeps an older open transaction hidden behind re-entrant hydrate during settleStaleCommittedWrite and commits it cleanly afterward', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 1, c: 0 } },
        });
        configureAutomergeStoragePort(port);
        type State = { a: number; b: number; c: number };
        const storage = createAutomergeStorage<State>('root', 'state', {
            rebasePending: ({ baseValue, pendingValue, hydratedValue }) => ({
                ...hydratedValue,
                a: pendingValue?.a !== baseValue?.a ? pendingValue!.a : hydratedValue.a,
                b: pendingValue?.b !== baseValue?.b ? pendingValue!.b : hydratedValue.b,
                c: pendingValue?.c !== baseValue?.c ? pendingValue!.c : hydratedValue.c,
            }),
        });

        expect(storage.hydrate?.()).toBe(true);

        const txOlder = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 1, c: 0 });
        });
        const txNewer = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 2, c: 0 });
        });

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && value?.b === 2 && !injected) {
                injected = true;
                doc.state = { a: 1, b: 2, c: 9 };
                storage.hydrate?.();
            }
            return value;
        });

        txNewer.commit();

        expect(injected).toBe(true);
        expect(doc.state).toEqual({ a: 1, b: 2, c: 9 });
        expect(storage.get()).toEqual({ a: 1, b: 2, c: 9 });

        txOlder.commit();

        expect(doc.state).toEqual({ a: 2, b: 2, c: 9 });
        expect(storage.get()).toEqual({ a: 2, b: 2, c: 9 });
    });

    it('preserves a re-entrant unscoped set authored via registerInboundProjector during absent-slot hydrate', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 1 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);

        let injected = false;
        storage.registerInboundProjector?.(({ value, purpose }) => {
            if (purpose === 'visible' && value?.count === 0 && !injected) {
                injected = true;
                storage.set({ count: 7 });
            }
            return value;
        });

        delete doc.state;

        expect(storage.hydrate?.()).toBe(true);
        expect(injected).toBe(true);
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        expect(storage.get()).toEqual({ count: 7 });

        flushAutomergeStorageWrites();

        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(doc.state).toEqual({ count: 7 });
        expect(storage.get()).toEqual({ count: 7 });
    });

    it('releases superseded unscoped pendings on commit so follow-up unscoped writes capture fresh base and preserve peer edits', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 1 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ a: number; b: number }>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 2 });
        });
        storage.set({ a: 2, b: 2 });
        tx2.scope(() => {
            storage.set({ a: 1, b: 99 });
        });
        tx2.commit();

        expect(doc.state).toEqual({ a: 1, b: 99 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        storage.set({ ...storage.get()!, a: 5 });
        expect(storage.get()).toEqual({ a: 5, b: 99 });

        doc.state = { a: 1, b: 777 };
        expect(storage.hydrate?.()).toBe(true);
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ a: 5, b: 777 });
        expect(storage.get()).toEqual({ a: 5, b: 777 });
    });

    it('passes visible purpose to inboundProjector during present-slot and absent-slot hydrate when only a hidden pending exists', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { count: 1 } },
        });
        configureAutomergeStoragePort(port);
        const observedPurposes: Array<{ count: number | null; purpose: 'baseline' | 'visible' }> = [];
        const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.registerInboundProjector?.(({ value, purpose }) => {
            observedPurposes.push({ count: value?.count ?? null, purpose });
            return value;
        });

        const tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 10 });
        });
        const tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ count: 20 });
        });
        tx2.commit();

        observedPurposes.length = 0;
        doc.state = { count: 30 };
        expect(storage.hydrate?.()).toBe(true);
        expect(observedPurposes[0]).toEqual({ count: 30, purpose: 'visible' });

        observedPurposes.length = 0;
        delete doc.state;
        expect(storage.hydrate?.()).toBe(true);
        expect(observedPurposes[0]).toEqual({ count: 0, purpose: 'visible' });
        expect(storage.get()).toEqual({ count: 0 });
        tx1.abort();
    });

    it('omits deleted optional durable fields instead of leaving undefined own properties when rebasing with a JSON-round-tripping inboundProjector', () => {
        type OptionalFieldState = { a: number; b?: number };
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 10 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<OptionalFieldState>('root', 'state', {
            toCrdt: (value) => value,
            fromCrdt: (value) => value,
        });

        expect(storage.hydrate?.()).toBe(true);
        storage.registerInboundProjector?.(({ value }) => {
            if (value === null) {
                return null;
            }
            const serialized = JSON.stringify(value);
            const roundTripped: OptionalFieldState = JSON.parse(serialized);
            return roundTripped;
        });

        storage.set({ a: 1 });
        doc.state = { a: 2, b: 10 };

        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ a: 2 });
        expect(Object.hasOwn(storage.get()!, 'b')).toBe(false);

        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ a: 2 });
        expect(Object.hasOwn(doc.state as Record<string, unknown>, 'b')).toBe(false);
        expect(storage.get()).toEqual({ a: 2 });
    });

    it.each(['unscoped', 'scoped'] as const)(
        'advances nextRevision when absent-slot hydrate bumps committedSetRevision so a subsequent %s write survives peer hydrate',
        (mode) => {
            const docs = new Map<string, TestDoc>([
                ['other', { state: { count: 0 } }],
                ['root', {}],
            ]);
            let triggeredHydrate = false;
            let storage!: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
            configureAutomergeStoragePort({
                getDoc: (docId) => docs.get(docId),
                getSemanticMessage: () => undefined,
                hasDoc: (docId) => docs.has(docId),
                mutateDoc: ({ docId, changeFn }) => {
                    const doc = docs.get(docId);
                    if (!doc) {
                        throw new Error(`Document not found: ${docId}`);
                    }
                    changeFn(doc);
                    if (docId === 'other' && !triggeredHydrate) {
                        triggeredHydrate = true;
                        storage.hydrate?.();
                    }
                },
            });

            const otherStorage = createAutomergeStorage<{ count: number }>('other', 'state');
            storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                hydrateMissing: () => ({ count: 0 }),
            });

            expect(otherStorage.hydrate?.()).toBe(true);
            expect(storage.hydrate?.()).toBe(false);

            otherStorage.set({ count: 1 });
            storage.clear();
            flushAutomergeStorageWrites();

            expect(triggeredHydrate).toBe(true);
            expect(Object.hasOwn(docs.get('root')!, 'state')).toBe(false);
            expect(countPendingAutomergeStorageWrites()).toBe(0);

            let tx: ReturnType<typeof runWithAutomergeStorageTransaction> | undefined;
            if (mode === 'scoped') {
                tx = runWithAutomergeStorageTransaction(undefined, () => {
                    storage.set({ count: 42 });
                });
            } else {
                storage.set({ count: 42 });
            }

            docs.get('root')!.state = { count: 99 };
            expect(storage.hydrate?.()).toBe(true);
            expect(storage.get()).toEqual({ count: 42 });

            if (tx) {
                tx.commit();
            } else {
                flushAutomergeStorageWrites();
            }

            expect(docs.get('root')!.state).toEqual({ count: 42 });
            expect(storage.get()).toEqual({ count: 42 });
            expect(countPendingAutomergeStorageWrites()).toBe(0);
        }
    );

    it('advances committedCacheRevision when absent-slot hydrate supersedes a claimed clear and an earlier flush throws', () => {
        const docs = new Map<string, TestDoc>([
            ['other', { state: { count: 0 } }],
            ['root', {}],
        ]);
        let triggeredHydrate = false;
        let observedDuringHydrate: { count: number } | null | undefined;
        let storage!: ReturnType<typeof createAutomergeStorage<{ count: number }>>;
        configureAutomergeStoragePort({
            getDoc: (docId) => docs.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                changeFn(doc);
                if (docId === 'other' && !triggeredHydrate) {
                    triggeredHydrate = true;
                    storage.hydrate?.();
                    observedDuringHydrate = storage.get();
                    throw new Error('simulated other flush failure');
                }
            },
        });

        const otherStorage = createAutomergeStorage<{ count: number }>('other', 'state');
        storage = createAutomergeStorage<{ count: number }>('root', 'state', {
            hydrateMissing: () => ({ count: 0 }),
        });

        expect(otherStorage.hydrate?.()).toBe(true);
        expect(storage.hydrate?.()).toBe(false);

        otherStorage.set({ count: 1 });
        storage.clear();

        expect(() => flushAutomergeStorageWrites()).toThrow('simulated other flush failure');
        expect(triggeredHydrate).toBe(true);
        expect(observedDuringHydrate).toEqual({ count: 0 });
        expect(storage.get()).toEqual({ count: 0 });
        expect(Object.hasOwn(docs.get('root')!, 'state')).toBe(false);
    });

    it('returns true from absent-slot hydrate when releasing an unclaimed clear reveals a surviving claimed set', () => {
        const docs = new Map<string, TestDoc>([
            ['other', { state: { count: 0 } }],
            ['root', {}],
        ]);
        let triggeredHydrate = false;
        let beforeHydrate: { count: number } | null | undefined;
        let hydrateReturn: boolean | undefined;
        let afterHydrate: { count: number } | null | undefined;
        let storage!: ReturnType<typeof createAutomergeStorage<{ count: number } | null>>;
        configureAutomergeStoragePort({
            getDoc: (docId) => docs.get(docId),
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                changeFn(doc);
                if (docId === 'other' && !triggeredHydrate) {
                    triggeredHydrate = true;
                    storage.clear();
                    beforeHydrate = storage.get();
                    hydrateReturn = storage.hydrate?.();
                    afterHydrate = storage.get();
                }
            },
        });

        const otherStorage = createAutomergeStorage<{ count: number }>('other', 'state');
        storage = createAutomergeStorage<{ count: number } | null>('root', 'state', {
            hydrateMissing: () => null,
        });

        expect(otherStorage.hydrate?.()).toBe(true);
        expect(storage.hydrate?.()).toBe(false);

        otherStorage.set({ count: 1 });
        storage.set({ count: 5 });

        flushAutomergeStorageWrites();

        expect(triggeredHydrate).toBe(true);
        expect(beforeHydrate).toBeNull();
        expect(hydrateReturn).toBe(true);
        expect(afterHydrate).toEqual({ count: 5 });
        expect(docs.get('root')!.state).toEqual({ count: 5 });
        expect(storage.get()).toEqual({ count: 5 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('passes visible purpose consistently and settles an unscoped pending whose localTag differs from missingRaw', () => {
        type RuntimeState = { count: number; localTag: string };
        const { doc, port } = createTestPort({
            initialDoc: { other: 1 },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<RuntimeState>('root', 'state', {
            hydrateMissing: () => ({ count: 0, localTag: 'missing' }),
            projectCommittedLocalState: ({ authorityValue, localValue }) => ({
                ...authorityValue,
                localTag: localValue.localTag,
            }),
        });

        expect(storage.hydrate?.()).toBe(false);

        const observedPurposes: Array<{ purpose: 'baseline' | 'visible'; value: RuntimeState | null }> = [];
        storage.registerInboundProjector?.(({ value, purpose }) => {
            observedPurposes.push({ purpose, value });
            return value;
        });

        storage.set({ count: 0, localTag: 'user-local' });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        doc.other = 2;
        storage.hydrate?.({ keepLocalRuntimeState: true });

        expect(observedPurposes).toEqual([{ purpose: 'visible', value: { count: 0, localTag: 'missing' } }]);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        expect(storage.get()).toEqual({ count: 0, localTag: 'user-local' });

        flushAutomergeStorageWrites();

        expect(Object.hasOwn(doc, 'state')).toBe(false);
    });

    it('advances committedSetRevision when settleStaleCommittedWrite runs after a higher-revision conflict so older unscoped pendings are superseded', () => {
        type State = { a: number; b: number };
        const docs = new Map<string, TestDoc>([
            ['other', { state: { a: 0, b: 0 } }],
            ['root', { state: { a: 1, b: 1 } }],
        ]);
        let failOtherFlush = true;
        let tx1CommitInFlight = false;
        let armedGetDocTrigger = false;
        let conflictNext = false;
        let conflictCaught = false;
        let tx2!: ReturnType<typeof runWithAutomergeStorageTransaction>;
        let tx1!: ReturnType<typeof runWithAutomergeStorageTransaction>;
        let storage!: ReturnType<typeof createAutomergeStorage<State>>;

        configureAutomergeStoragePort({
            getDoc: (docId) => {
                if (docId === 'root' && armedGetDocTrigger) {
                    armedGetDocTrigger = false;
                    tx2.scope(() => {
                        storage.set({ a: 1, b: 30 });
                    });
                    conflictNext = true;
                    try {
                        tx2.commit();
                    } catch (error) {
                        conflictCaught = error instanceof AutomergeStorageWriteConflictError;
                    } finally {
                        conflictNext = false;
                    }
                }
                return docs.get(docId);
            },
            getSemanticMessage: () => undefined,
            hasDoc: (docId) => docs.has(docId),
            mutateDoc: ({ docId, changeFn }) => {
                const doc = docs.get(docId);
                if (!doc) {
                    throw new Error(`Document not found: ${docId}`);
                }
                if (docId === 'root' && conflictNext) {
                    doc.state = { a: 1, b: 9 };
                    throw new AutomergeStorageWriteConflictError('conflict');
                }
                changeFn(doc);
                if (docId === 'other' && failOtherFlush) {
                    failOtherFlush = false;
                    tx1CommitInFlight = true;
                    try {
                        tx1.commit();
                    } finally {
                        tx1CommitInFlight = false;
                    }
                    throw new Error('simulated other flush failure');
                }
                if (docId === 'root' && tx1CommitInFlight) {
                    armedGetDocTrigger = true;
                }
            },
        });

        const otherStorage = createAutomergeStorage<State>('other', 'state');
        storage = createAutomergeStorage<State>('root', 'state');

        expect(otherStorage.hydrate?.()).toBe(true);
        expect(storage.hydrate?.()).toBe(true);

        tx2 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 3 });
        });
        tx1 = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, b: 4 });
        });
        otherStorage.set({ a: 1, b: 1 });
        storage.set({ a: 99, b: 1 });
        tx1.scope(() => {
            storage.set({ a: 1, b: 2 });
        });

        expect(() => flushAutomergeStorageWrites()).toThrow('simulated other flush failure');
        expect(conflictCaught).toBe(true);

        tx2.abort();
        flushAutomergeStorageWrites();

        expect(docs.get('root')!.state).toEqual({ a: 1, b: 9 });
        expect(storage.get()).toEqual({ a: 1, b: 9 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('present-slot hydrate releases a superseded unscoped pending after a deferred baseline so a follow-up write preserves peer edits', () => {
        const { doc, port } = createTestPort({
            initialDoc: { state: { a: 1, b: 1 } },
        });
        configureAutomergeStoragePort(port);
        const storage = createAutomergeStorage<{ a: number; b: number }>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const commitTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 2 });
        });
        const otherTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 3, b: 3 });
        });
        storage.set({ a: 4, b: 4 });
        commitTransaction.scope(() => storage.set({ a: 5, b: 5 }));
        configureAutomergeStoragePort(null);
        commitTransaction.commit();
        configureAutomergeStoragePort(port);

        doc.state = { a: 1, b: 9 };
        expect(storage.hydrate?.()).toBe(true);
        expect(storage.get()).toEqual({ a: 1, b: 9 });

        storage.set({ ...storage.get()!, a: 5 });
        doc.state = { a: 1, b: 777 };
        expect(storage.hydrate?.()).toBe(true);
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ a: 5, b: 777 });
        expect(storage.get()).toEqual({ a: 5, b: 777 });
        otherTransaction.abort();
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });

    it('settleStaleCommittedWrite releases a superseded unscoped pending after a deferred baseline and reentrant conflict so a follow-up write preserves peer edits', () => {
        type State = { a: number; b: number };
        const doc: TestDoc = { state: { a: 1, b: 1 } };
        let conflictNext = false;
        let armedGetDocTrigger = false;
        let conflictCaught = false;
        let conflictingTransaction!: ReturnType<typeof runWithAutomergeStorageTransaction>;
        let storage!: ReturnType<typeof createAutomergeStorage<State>>;
        const port: TestPort = {
            getDoc: (docId) => {
                if (docId === 'root' && armedGetDocTrigger) {
                    armedGetDocTrigger = false;
                    conflictNext = true;
                    try {
                        conflictingTransaction.commit();
                    } catch (error) {
                        conflictCaught = error instanceof AutomergeStorageWriteConflictError;
                    } finally {
                        conflictNext = false;
                    }
                }
                return doc;
            },
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ docId, changeFn }) => {
                if (docId === 'root' && conflictNext) {
                    doc.state = { a: 1, b: 9 };
                    throw new AutomergeStorageWriteConflictError('conflict');
                }
                changeFn(doc);
            },
        };
        configureAutomergeStoragePort(port);
        storage = createAutomergeStorage<State>('root', 'state');

        expect(storage.hydrate?.()).toBe(true);

        const committingTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 2, b: 2 });
        });
        conflictingTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 3, b: 3 });
        });
        const deferredTransaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 4, b: 4 });
        });
        storage.set({ a: 5, b: 5 });
        deferredTransaction.scope(() => storage.set({ a: 6, b: 6 }));
        configureAutomergeStoragePort(null);
        deferredTransaction.commit();
        configureAutomergeStoragePort(port);
        committingTransaction.scope(() => storage.set({ a: 7, b: 7 }));

        armedGetDocTrigger = true;
        committingTransaction.commit();
        expect(conflictCaught).toBe(true);
        expect(storage.get()).toEqual({ a: 1, b: 9 });
        conflictingTransaction.abort();

        storage.set({ ...storage.get()!, a: 5 });
        doc.state = { a: 1, b: 777 };
        expect(storage.hydrate?.()).toBe(true);
        flushAutomergeStorageWrites();

        expect(doc.state).toEqual({ a: 5, b: 777 });
        expect(storage.get()).toEqual({ a: 5, b: 777 });
        expect(countPendingAutomergeStorageWrites()).toBe(0);
    });
});
