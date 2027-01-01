import { change, from, getObjectId, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '../createAutomergeStorage';

type SlotState = Record<string, number>;

type Row = { id: string; name: string };
type RowSlot = { rows: Row[] };
type RowDoc = { slot: RowSlot } & Record<string, unknown>;

type TestDoc = {
    [key: string]: unknown;
};

type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

const createTestPort = (doc: TestDoc): TestPort => ({
    getDoc: () => doc,
    getSemanticMessage: () => undefined,
    hasDoc: () => true,
    mutateDoc: ({ changeFn }) => {
        changeFn(doc);
    },
});

const deduplicateRows = (slot: RowSlot): RowSlot => {
    const seen = new Set<string>();
    const rows: Row[] = [];
    for (const row of slot.rows) {
        if (seen.has(row.id)) {
            continue;
        }
        seen.add(row.id);
        rows.push({ id: row.id, name: row.name });
    }
    return { rows };
};

/**
 * The committed-write re-anchor contract: when one pending's commit re-anchors
 * the adapter's other pendings, the fresh `baseValue` and the fresh presence
 * snapshot describe the same document instant. The stale-presence mutation —
 * `remaining.baseDocumentPresence = remaining.baseDocumentPresence ??
 * baseDocumentPresence` — keeps a snapshot from before the intervening commit
 * while the base moves to after it, and this is the shape that catches it: the
 * re-anchored pending's flush then reads the peer's newer deletion through a
 * document that (at its base moment) held the slot, treats the row as its own
 * stranded seed, and resurrects what a peer dropped. With the fresh snapshot
 * the same absence is a peer deletion that stands.
 */
describe('createAutomergeStorage committed-write presence refresh', () => {
    let frames: FrameRequestCallback[];

    beforeEach(() => {
        frames = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        configureAutomergeStoragePort(null);
    });

    afterEach(() => {
        resetAutomergeStorageProjections('root');
        configureAutomergeStoragePort(null);
        flushAutomergeStorageWrites();
        vi.unstubAllGlobals();
    });

    it('flushes a re-anchored pending against the presence of its re-anchor moment, not its creation', () => {
        const doc: TestDoc = {};
        configureAutomergeStoragePort(createTestPort(doc));
        const storage = createAutomergeStorage<SlotState>('root', 'slot');

        // The foreign pending is created while the document lacks the slot, so
        // its creation-time snapshot proves an absence. It stays unflushed.
        const foreign = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, x: 2 });
        });

        // The intervening commit lands the slot and re-anchors the foreign
        // pending: its base becomes the post-commit projection, and its
        // presence must be captured from that same post-commit document —
        // which now holds the slot.
        const current = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ a: 1, x: 2 });
        });
        current.commit();
        expect(doc.slot).toEqual({ a: 1, x: 2 });

        // A peer deletes the whole slot after the re-anchor moment.
        delete doc.slot;

        // The re-anchored pending flushes its unchanged copy: the base and the
        // fresh snapshot agree the document held the slot when the base was
        // captured, so the absence is a peer's newer deletion and stands. A
        // stale creation-time snapshot would read the absence as proven-never,
        // take the copy for this writer's own stranded seed, and resurrect
        // the deleted slot.
        foreign.commit();

        expect(doc.slot).toBeUndefined();
        expect(storage.get()).toBeNull();
    });

    it('retains raw captured presence for uniquely held rows when fromCrdt deduplicates another row (#6883)', () => {
        let doc: Doc<RowDoc> = from<RowDoc>({
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'b', name: 'b1' },
                    { id: 'c', name: 'c0' },
                ],
            },
        });
        configureAutomergeStoragePort({
            getDoc: () => doc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                doc = change(doc, (draft) => {
                    changeFn(draft);
                });
            },
        });
        const storage = createAutomergeStorage<RowSlot>('root', 'slot', { fromCrdt: deduplicateRows });

        // Hydrate baseValue through the deduplicating fromCrdt sanitizer.
        expect(storage.hydrate).toBeDefined();
        storage.hydrate?.();
        expect(storage.get()).toStrictEqual({
            rows: [
                { id: 'a', name: 'a0' },
                { id: 'b', name: 'b0' },
                { id: 'c', name: 'c0' },
            ],
        });

        // Stage a local transactional write carrying row `a` unchanged; this
        // captures raw baseDocumentPresence with [a, b0, b1, c].
        const pending = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                ],
            });
        });

        // Before flush, a peer deletes `a`, removes duplicate `b1`, edits
        // `b0.name`, and reorders `c` before `b0`.
        doc = change(doc, (draft) => {
            draft.slot.rows.splice(0, 1); // delete a
            draft.slot.rows.splice(1, 1); // drop duplicate b1
            draft.slot.rows[0]!.name = 'b-peer';
            const movedB: Row = { id: draft.slot.rows[0]!.id, name: draft.slot.rows[0]!.name };
            draft.slot.rows.splice(0, 1);
            draft.slot.rows.push(movedB); // reorder [c, b]
        });
        const cObjectId = getObjectId(doc.slot.rows[0]);
        const bObjectId = getObjectId(doc.slot.rows[1]);

        pending.commit();

        expect(structuredClone(doc.slot.rows)).toStrictEqual([
            { id: 'c', name: 'c0' },
            { id: 'b', name: 'b-peer' },
        ]);
        expect(getObjectId(doc.slot.rows[0])).toBe(cObjectId);
        expect(getObjectId(doc.slot.rows[1])).toBe(bObjectId);
    });
});
