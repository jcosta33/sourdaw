import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '../createAutomergeStorage';

// Audit CC-5 / CC-7 — the two non-committing terminals of a pending write.
//
// `recordCommittedWrite` (commit) and `abortPendingWrite` (abort) both
// recompute the visible value and re-notify subscribers. The other two exits
// did not:
//   * CC-5 `didDiscard` — reached when `prepare()` returns null. Sound for the
//     superseded-unscoped trigger, but for the doc-absent trigger it left the
//     cache serving an optimistic value that never reached the document.
//   * CC-7 `preparationFailed` — reached when `prepare()` throws. The pending
//     was left in the write set with its animation frame already cancelled and
//     never re-armed, so the adapter stopped persisting entirely.
//
// Both are the same invariant: a write that did not reach the document must
// not leave the cache claiming that it did.

type TestDoc = { [key: string]: unknown };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

type TestPortHandle = {
    doc: TestDoc;
    port: TestPort;
    setHasDoc: (value: boolean) => void;
    setMutationFails: (value: boolean) => void;
};

function createTestPort(): TestPortHandle {
    const doc: TestDoc = {};
    let hasDoc = true;
    let mutationFails = false;
    return {
        doc,
        port: {
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => hasDoc,
            mutateDoc: ({ changeFn }) => {
                if (mutationFails) {
                    throw new Error('mutation failed');
                }
                changeFn(doc);
            },
        },
        setHasDoc: (value) => {
            hasDoc = value;
        },
        setMutationFails: (value) => {
            mutationFails = value;
        },
    };
}

describe('createAutomergeStorage — non-committing write terminals', () => {
    // A faithful animation-frame queue: only callbacks that are still armed
    // run. A stale handle that `cancelAnimationFrame` removed must never fire,
    // which is exactly what makes the CC-7 orphan observable.
    let armedFrames: Map<number, FrameRequestCallback>;
    let nextFrameHandle: number;

    const runArmedFrames = (): void => {
        const due = [...armedFrames.entries()];
        armedFrames.clear();
        for (const [, callback] of due) {
            callback(0);
        }
    };

    beforeEach(() => {
        armedFrames = new Map();
        nextFrameHandle = 1;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
            const handle = nextFrameHandle;
            nextFrameHandle += 1;
            armedFrames.set(handle, callback);
            return handle;
        });
        vi.stubGlobal('cancelAnimationFrame', (handle: number): void => {
            armedFrames.delete(handle);
        });
        configureAutomergeStoragePort(null);
    });

    afterEach(() => {
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    });

    describe('deferred pre-authority seed', () => {
        it('keeps a seed visible when the port appears before a document exists', () => {
            const { doc, port, setHasDoc } = createTestPort();
            const storage = createAutomergeStorage<{ count: number }>('root', 'state');

            storage.set({ count: 1 });
            setHasDoc(false);
            configureAutomergeStoragePort(port);

            flushAutomergeStorageWrites();

            expect(Object.hasOwn(doc, 'state')).toBe(false);
            expect(storage.get()).toEqual({ count: 1 });

            storage.set({ count: 2 });
            flushAutomergeStorageWrites();
            expect(storage.get()).toEqual({ count: 2 });

            setHasDoc(true);
            storage.set({ count: 3 });
            runArmedFrames();

            expect(doc.state).toEqual({ count: 3 });
            expect(storage.get()).toEqual({ count: 3 });
        });
    });

    describe('observed document authority', () => {
        it('rolls back a local write after an observed missing slot loses its document', () => {
            const { doc, port, setHasDoc } = createTestPort();
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state');

            expect(storage.hydrate?.()).toBe(false);
            storage.set({ count: 2 });
            setHasDoc(false);

            flushAutomergeStorageWrites();

            expect(Object.hasOwn(doc, 'state')).toBe(false);
            expect(storage.get()).toBeNull();
        });

        it('rolls back a failed mutation retry when the observed document disappears', () => {
            const { doc, port, setHasDoc, setMutationFails } = createTestPort();
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state');

            storage.set({ count: 2 });
            setMutationFails(true);
            expect(() => flushAutomergeStorageWrites()).toThrow('mutation failed');
            expect(storage.get()).toEqual({ count: 2 });

            setMutationFails(false);
            setHasDoc(false);
            flushAutomergeStorageWrites();

            expect(Object.hasOwn(doc, 'state')).toBe(false);
            expect(storage.get()).toBeNull();
        });
    });

    describe('discarded write (audit CC-5)', () => {
        it('rolls the cache back to the last committed value when the document is absent', () => {
            const { doc, port, setHasDoc } = createTestPort();
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state');
            const notified: Array<{ count: number } | null> = [];
            storage.subscribe?.(() => {
                notified.push(storage.get());
            });

            storage.set({ count: 1 });
            flushAutomergeStorageWrites();
            expect(doc.state).toEqual({ count: 1 });

            // Authority dropped away between a project reset and the next load,
            // so `createMutation` cannot reach a document and returns null.
            setHasDoc(false);
            storage.set({ count: 2 });
            expect(storage.get()).toEqual({ count: 2 });

            flushAutomergeStorageWrites();

            // The optimistic value never reached the document…
            expect(doc.state).toEqual({ count: 1 });
            // …so the adapter must stop serving it and re-notify subscribers.
            expect(storage.get()).toEqual({ count: 1 });
            expect(notified.at(-1)).toEqual({ count: 1 });
        });

        it('stays silent when the discarded write was merely superseded', () => {
            // The superseded-unscoped trigger is already sound: the discarded
            // pending is not the visible value, so recomputing must not
            // produce a spurious notification. This pins that the CC-5 fix
            // does not turn a correct quiet discard into a UI churn source.
            const { doc, port } = createTestPort();
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state');

            storage.set({ count: 1 });

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ count: 2 });
            });
            transaction.commit();
            expect(doc.state).toEqual({ count: 2 });

            const notifiedAfterCommit: Array<{ count: number } | null> = [];
            storage.subscribe?.(() => {
                notifiedAfterCommit.push(storage.get());
            });

            // The older unscoped pending now flushes and is correctly skipped.
            flushAutomergeStorageWrites();

            expect(doc.state).toEqual({ count: 2 });
            expect(storage.get()).toEqual({ count: 2 });
            expect(notifiedAfterCommit).toEqual([]);
        });
    });

    describe('failed preparation (audit CC-7)', () => {
        it('keeps persisting later writes after a serialization failure', () => {
            const { doc, port } = createTestPort();
            configureAutomergeStoragePort(port);
            let serializationFails = false;
            const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                toCrdt: (value) => {
                    if (serializationFails) {
                        throw new Error('value is not serializable');
                    }
                    return value;
                },
            });

            storage.set({ count: 1 });
            runArmedFrames();
            expect(doc.state).toEqual({ count: 1 });

            serializationFails = true;
            storage.set({ count: 2 });
            expect(() => {
                flushAutomergeStorageWrites();
            }).toThrow('value is not serializable');

            // The failed write cannot ever reach the document, so the adapter
            // must not keep serving it as though it had.
            expect(storage.get()).toEqual({ count: 1 });

            // Recovery: a later, serializable write must still persist through
            // the ordinary animation-frame path. The orphaned pending used to
            // occupy the owner slot with a cancelled frame, so no later write
            // ever armed a frame again and the store silently stopped saving.
            serializationFails = false;
            storage.set({ count: 3 });
            runArmedFrames();

            expect(doc.state).toEqual({ count: 3 });
            expect(storage.get()).toEqual({ count: 3 });
        });

        it('surfaces the preparation failure to a scoped transaction commit', () => {
            const { doc, port } = createTestPort();
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                toCrdt: () => {
                    throw new Error('value is not serializable');
                },
            });

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ count: 1 });
            });

            expect(() => {
                transaction.commit();
            }).toThrow('value is not serializable');
            expect(Object.hasOwn(doc, 'state')).toBe(false);
            expect(storage.get()).toBeNull();
        });
    });

    describe('abort re-projection for an external view', () => {
        it('re-projects the committed baseline for the current view when a pending write aborts', () => {
            type View = 'A' | 'B';
            type ViewState = { view: View; processors: string[] };
            const { doc, port } = createTestPort();
            const documentSlot: { racks: Record<View, string[]> } = {
                racks: { A: ['chord-a'], B: ['arp-b'] },
            };
            doc.state = documentSlot;
            configureAutomergeStoragePort(port);

            let view: View = 'B';
            let decodedRacks: Record<View, string[]> = { A: [], B: [] };
            const storage = createAutomergeStorage<ViewState>('root', 'state', {
                fromCrdt: (value) => {
                    decodedRacks = (value as unknown as typeof documentSlot).racks;
                    return { view, processors: decodedRacks[view] };
                },
                reprojectCommittedOnAbort: true,
            });

            expect(storage.hydrate?.()).toBe(true);
            expect(storage.get()).toEqual({ view: 'B', processors: ['arp-b'] });

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ view: 'B', processors: ['arp-b', 'edited-b'] });
            });
            expect(doc.state).toEqual(documentSlot);

            view = 'A';
            storage.setProjected?.({ view: 'A', processors: ['chord-a'] });
            expect(storage.get()).toEqual({ view: 'A', processors: ['chord-a'] });

            transaction.abort();

            expect(storage.get()).toEqual({ view: 'A', processors: ['chord-a'] });
            expect(doc.state).toEqual(documentSlot);
        });

        it('re-projects every pending write when a device switch lands while two overlap', () => {
            type View = 'A' | 'B';
            type ViewState = { view: View; processors: string[] };
            const { doc, port } = createTestPort();
            const documentSlot: { racks: Record<View, string[]> } = {
                racks: { A: ['chord-a'], B: ['arp-b'] },
            };
            doc.state = documentSlot;
            configureAutomergeStoragePort(port);
            let view: View = 'B';
            const storage = createAutomergeStorage<ViewState>('root', 'state', {
                fromCrdt: (value) => ({
                    view,
                    processors: (value as unknown as typeof documentSlot).racks[view],
                }),
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);

            const first = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ view: 'B', processors: ['arp-b', 'first'] });
            });
            const second = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ view: 'B', processors: ['arp-b', 'second'] });
            });

            view = 'A';
            storage.setProjected?.({ view: 'A', processors: ['chord-a'] }, { reprojectPending: true });
            expect(storage.get()).toEqual({ view: 'A', processors: ['chord-a'] });

            second.abort();
            expect(storage.get()).toEqual({ view: 'A', processors: ['chord-a'] });

            first.abort();
            expect(storage.get()).toEqual({ view: 'A', processors: ['chord-a'] });
        });

        it('keeps the older pending value visible when a newer overlapping write aborts on the same view', () => {
            const { doc, port } = createTestPort();
            doc.state = { processors: ['arp-b'] };
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ processors: string[] }>('root', 'state');
            expect(storage.hydrate?.()).toBe(true);

            const first = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ processors: ['arp-b', 'first'] });
            });
            const second = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ processors: ['arp-b', 'second'] });
            });

            second.abort();
            expect(storage.get()).toEqual({ processors: ['arp-b', 'first'] });
            expect(doc.state).toEqual({ processors: ['arp-b'] });

            first.abort();
            expect(storage.get()).toEqual({ processors: ['arp-b'] });
        });

        it('does not notify when a view switch and abort leave the same visible content', () => {
            type View = 'A' | 'B';
            type ViewState = { view: View; processors: string[] };
            const { doc, port } = createTestPort();
            doc.state = { racks: { A: ['chord-a'], B: ['arp-b'] } };
            configureAutomergeStoragePort(port);
            let view: View = 'B';
            const storage = createAutomergeStorage<ViewState>('root', 'state', {
                fromCrdt: (value) => ({
                    view,
                    processors: (value as unknown as { racks: Record<View, string[]> }).racks[view],
                }),
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ view: 'B', processors: ['arp-b', 'edited-b'] });
            });
            view = 'A';
            storage.setProjected?.({ view: 'A', processors: ['chord-a'] });

            const notified: unknown[] = [];
            storage.subscribe?.(() => notified.push(storage.get()));
            transaction.abort();

            expect(storage.get()).toEqual({ view: 'A', processors: ['chord-a'] });
            expect(notified).toEqual([]);
        });

        it('does not re-project a retained deferred baseline when a pending write aborts', () => {
            const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                reprojectCommittedOnAbort: true,
            });

            storage.set({ count: 7 });
            runArmedFrames();

            const { doc, port } = createTestPort();
            doc.state = { count: 1 };
            configureAutomergeStoragePort(port);

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ count: 9 });
            });
            transaction.abort();

            expect(storage.get()).toEqual({ count: 7 });
        });
    });

    describe('abort re-projection under changed document authority', () => {
        type Transport = { tempo: number; playing: boolean };
        const DEFAULT_TRANSPORT: Transport = { tempo: 120, playing: false };

        it('keeps the prior committed baseline and still recomputes when abort re-decoding throws', () => {
            const { doc, port } = createTestPort();
            doc.state = { value: 1 };
            configureAutomergeStoragePort(port);
            let explode = false;
            const storage = createAutomergeStorage<{ value: number }>('root', 'state', {
                fromCrdt: (raw) => {
                    if (explode) {
                        throw new Error('unsupported schema');
                    }
                    return { value: raw.value };
                },
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);
            const notified: Array<{ value: number } | null> = [];
            storage.subscribe?.(() => notified.push(storage.get()));
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ value: 2 });
            });
            explode = true;

            expect(() => transaction.abort()).not.toThrow();

            expect(storage.get()).toEqual({ value: 1 });
            expect(notified.at(-1)).toEqual({ value: 1 });
        });

        it('forgets the hydrated document when abort re-decoding adopts a peer-moved document', () => {
            const { doc, port } = createTestPort();
            doc.state = { value: 1 };
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ value: number }>('root', 'state', {
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ value: 9 });
            });
            doc.state = { value: 2 };

            transaction.abort();
            expect(storage.get()).toEqual({ value: 2 });

            doc.state = { value: 1 };
            expect(storage.hydrate?.()).toBe(true);
            expect(storage.get()).toEqual({ value: 1 });
        });

        it('keeps an opted-in local runtime field when a pending write aborts', () => {
            const { doc, port } = createTestPort();
            doc.state = { tempo: 90 };
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<Transport>('root', 'state', {
                toCrdt: ({ tempo }) => ({ tempo, playing: false }),
                fromCrdt: (raw) => ({ ...DEFAULT_TRANSPORT, tempo: raw.tempo }),
                hydrateMissing: () => DEFAULT_TRANSPORT,
                isLocalRuntimeStateUpdate: ({ currentValue, nextValue }) => currentValue.tempo === nextValue.tempo,
                preserveLocalRuntimeStateOnRecompute: true,
                projectCommittedLocalState: ({ authorityValue, localValue }) => ({
                    ...authorityValue,
                    playing: localValue.playing,
                }),
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);
            storage.set({ tempo: 90, playing: true });
            expect(storage.get()).toEqual({ tempo: 90, playing: true });

            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ tempo: 120, playing: false });
            });
            storage.set({ tempo: 120, playing: true });
            expect(storage.get()).toEqual({ tempo: 120, playing: true });

            transaction.abort();

            expect(storage.get()).toEqual({ tempo: 90, playing: true });
        });

        it('keeps a hydrate-kept local runtime field when a pending write aborts', () => {
            const { doc, port } = createTestPort();
            doc.state = { tempo: 90 };
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<Transport>('root', 'state', {
                toCrdt: ({ tempo }) => ({ tempo, playing: false }),
                fromCrdt: (raw) => ({ ...DEFAULT_TRANSPORT, tempo: raw.tempo }),
                hydrateMissing: () => DEFAULT_TRANSPORT,
                projectCommittedLocalState: ({ authorityValue, localValue }) => ({
                    ...authorityValue,
                    playing: localValue.playing,
                }),
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                storage.set({ tempo: 90, playing: true });
            });
            doc.state = { tempo: 150 };
            expect(storage.hydrate?.({ keepLocalRuntimeState: true })).toBe(true);
            expect(storage.get()).toEqual({ tempo: 150, playing: true });

            transaction.abort();

            expect(storage.get()).toEqual({ tempo: 150, playing: true });
        });

        it('stays silent when abort re-projection restores a structurally equal committed baseline', () => {
            const { doc, port } = createTestPort();
            doc.state = { count: 0 };
            configureAutomergeStoragePort(port);
            const storage = createAutomergeStorage<{ count: number }>('root', 'state', {
                reprojectCommittedOnAbort: true,
            });
            expect(storage.hydrate?.()).toBe(true);

            const first = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 1 }));
            const second = runWithAutomergeStorageTransaction(undefined, () => storage.set({ count: 2 }));
            second.commit();

            const notified: Array<{ count: number } | null> = [];
            storage.subscribe?.(() => notified.push(storage.get()));
            first.abort();

            expect(storage.get()).toEqual({ count: 2 });
            expect(notified).toEqual([]);
        });
    });
});
