import { change, from, getObjectId, load, save } from '@automerge/automerge';
import { describe, it, expect } from 'vitest';

import { reconcileCrdtSlot, type CrdtSlotPresence } from '../reconcileCrdtSlot';

type Doc = { [key: string]: unknown };

type Row = { id: string; name: string; beat?: number };

describe('reconcileCrdtSlot record removal candidates', () => {
    it.each(['add offset', 'remove owned field'] as const)(
        'checks only removal candidates on an Automerge record: %s',
        (operation) => {
            type Clip = {
                id: string;
                name: string;
                startBeat: number;
                duration: number;
                canonical?: string;
                peerDeleted?: string;
                peerOnly?: string;
                audioOffsetSeconds?: number;
            };
            const base: Clip = {
                id: 'clip',
                name: 'original',
                startBeat: 4,
                duration: 8,
                canonical: 'owned',
                peerDeleted: 'old',
            };
            const initial = from<{ slot: Clip }>({ slot: base });
            const peer = change(initial, (draft) => {
                draft.slot.name = 'peer edit';
                draft.slot.peerOnly = 'peer field';
                delete draft.slot.peerDeleted;
            });
            const rowId = getObjectId(peer.slot);
            const desired: Clip = { ...base };
            if (operation === 'add offset') {
                desired.audioOffsetSeconds = 0;
            } else {
                delete desired.canonical;
            }
            const descriptors: PropertyKey[] = [];
            const result = change(peer, (draft) => {
                const observed = new Proxy(draft.slot, {
                    getOwnPropertyDescriptor(target, property) {
                        descriptors.push(property);
                        return Reflect.getOwnPropertyDescriptor(target, property);
                    },
                });
                reconcileCrdtSlot({
                    doc: { slot: observed },
                    key: 'slot',
                    baseValue: base,
                    value: desired,
                    documentPresence: { slot: base },
                });
            });

            expect(getObjectId(result.slot)).toBe(rowId);
            expect(result.slot.name).toBe('peer edit');
            expect(result.slot.peerOnly).toBe('peer field');
            expect(Object.hasOwn(result.slot, 'peerDeleted')).toBe(false);
            const addingOffset = operation === 'add offset';
            expect(result.slot.audioOffsetSeconds).toBe(addingOffset ? 0 : undefined);
            expect(Object.hasOwn(result.slot, 'canonical')).toBe(addingOffset);
            expect(descriptors).toStrictEqual(addingOffset ? [] : ['canonical']);
        }
    );

    it('respects own membership and enumerability without evaluating a retained getter', () => {
        let getterReads = 0;
        const target = Object.create({ inheritedTarget: 'inherited' }) as Record<string, unknown>;
        Object.defineProperties(target, {
            retained: {
                enumerable: true,
                configurable: true,
                get: () => {
                    getterReads += 1;
                    return 'kept';
                },
            },
            hiddenTarget: { value: 'hidden', enumerable: false, configurable: true },
            hiddenBase: { value: 'remove', enumerable: true, configurable: true },
            hiddenDesired: { value: 'keep', enumerable: true, configurable: true },
            inheritedBase: { value: 'keep', enumerable: true, configurable: true },
            undefinedOwned: { value: undefined, enumerable: true, configurable: true },
            peerOnly: { value: 'peer', enumerable: true, configurable: true },
        });
        const base = Object.create({ inheritedBase: 'inherited' }) as Record<string, unknown>;
        Object.assign(base, {
            retained: 'kept',
            hiddenTarget: 'hidden',
            hiddenDesired: 'keep',
            undefinedOwned: undefined,
        });
        Object.defineProperty(base, 'hiddenBase', { value: 'remove', enumerable: false });
        const desired: Record<string, unknown> = { retained: 'kept', added: 0 };
        Object.defineProperty(desired, 'hiddenDesired', { value: 'keep', enumerable: false });

        reconcileCrdtSlot({ doc: { slot: target }, key: 'slot', baseValue: base, value: desired });

        expect(getterReads).toBe(0);
        expect(Object.hasOwn(target, 'hiddenTarget')).toBe(true);
        expect(Object.hasOwn(target, 'hiddenBase')).toBe(false);
        expect(Object.hasOwn(target, 'hiddenDesired')).toBe(true);
        expect(Object.hasOwn(target, 'inheritedBase')).toBe(true);
        expect(Object.hasOwn(target, 'inheritedTarget')).toBe(false);
        expect(Object.hasOwn(target, 'undefinedOwned')).toBe(false);
        expect(target.peerOnly).toBe('peer');
        expect(target.added).toBe(0);
    });
});

function slotOf(doc: Doc): { rows: Row[] } {
    return doc.slot as { rows: Row[] };
}

describe('reconcileCrdtSlot', () => {
    it('edits a changed row in place and leaves the untouched row object identical', () => {
        const untouched: Row = { id: 'b', name: 'b0' };
        const doc: Doc = { slot: { rows: [{ id: 'a', name: 'a0' }, untouched] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
            value: {
                rows: [
                    { id: 'a', name: 'a1' },
                    { id: 'b', name: 'b0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.name)).toStrictEqual(['a1', 'b0']);
        expect(slotOf(doc).rows[1]).toBe(untouched);
    });

    it('deletes a row the writer saw and then dropped', () => {
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
            value: { rows: [{ id: 'a', name: 'a0' }] },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['a']);
    });

    it('preserves a document row the writer never had in hand', () => {
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'quarantined', name: 'unreadable' },
                    { id: 'a', name: 'a0' },
                ],
            },
        };

        // The writer's projection rejected `quarantined`, so it is in neither
        // the base it read nor the value it wrote.
        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [{ id: 'a', name: 'a0' }] },
            value: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'new', name: 'new0' },
                ],
            },
        });

        const rowIds = slotOf(doc).rows.map((row) => row.id);
        expect(rowIds.sort()).toStrictEqual(['a', 'new', 'quarantined']);
        expect(slotOf(doc).rows.find((row) => row.id === 'quarantined')?.name).toBe('unreadable');
    });

    it('does not resurrect a row the document dropped while the writer carries it unchanged', () => {
        const doc: Doc = { slot: { rows: [{ id: 'a', name: 'a0' }] } };

        // The writer saw `peer` in its base and still carries it, unchanged.
        // Its absence from the document is a peer's concurrent deletion, and
        // the write owns no delta on that row.
        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'peer', name: 'p0' },
                ],
            },
            value: {
                rows: [
                    { id: 'a', name: 'a1' },
                    { id: 'peer', name: 'p0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['a']);
        expect(slotOf(doc).rows[0]?.name).toBe('a1');
    });

    it('still inserts a genuinely new row the base never carried', () => {
        const doc: Doc = { slot: { rows: [{ id: 'a', name: 'a0' }] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [{ id: 'a', name: 'a0' }] },
            value: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'new', name: 'n0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['a', 'new']);
    });

    it('re-inserts a document-lacking row the writer changed relative to its base', () => {
        const doc: Doc = { slot: { rows: [{ id: 'a', name: 'a0' }] } };

        // The writer edited `peer` after seeing it, so the re-insertion
        // carries the writer's own delta and is its to write.
        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'peer', name: 'p0' },
                ],
            },
            value: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'peer', name: 'p1' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['a', 'peer']);
        expect(slotOf(doc).rows[1]?.name).toBe('p1');
    });

    it('replaces a primitive collection as one value rather than merging by position', () => {
        const doc: Doc = { slot: { frequencies: [440, 880, 1760] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { frequencies: [440, 880, 1760] },
            value: { frequencies: [432, 864] },
        });

        expect((doc.slot as { frequencies: number[] }).frequencies).toStrictEqual([432, 864]);
    });

    it('replaces a collection whose rows carry no identity as one value', () => {
        const original = [{ beat: 0, value: 1 }];
        const doc: Doc = { slot: { points: original } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { points: [{ beat: 0, value: 1 }] },
            value: {
                points: [
                    { beat: 0, value: 1 },
                    { beat: 4, value: 0.5 },
                ],
            },
        });

        const points = (doc.slot as { points: { beat: number; value: number }[] }).points;
        expect(points).toStrictEqual([
            { beat: 0, value: 1 },
            { beat: 4, value: 0.5 },
        ]);
        expect(points).not.toBe(original);
    });

    it('reconciles an id-less collection row by row when the field supplies an identity', () => {
        const untouched = { busId: 'bus-b', level: 0.2 };
        const doc: Doc = { slot: { sends: [{ busId: 'bus-a', level: 0.5 }, untouched] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                sends: [
                    { busId: 'bus-a', level: 0.5 },
                    { busId: 'bus-b', level: 0.2 },
                ],
            },
            value: {
                sends: [
                    { busId: 'bus-a', level: 0.9 },
                    { busId: 'bus-b', level: 0.2 },
                ],
            },
            identityByField: {
                sends: (row) => (typeof row.busId === 'string' ? row.busId : null),
            },
        });

        const sends = (doc.slot as { sends: { busId: string; level: number }[] }).sends;
        expect(sends.map((send) => send.level)).toStrictEqual([0.9, 0.2]);
        expect(sends[1]).toBe(untouched);
    });

    it('applies the writers ordering when a collection is reordered', () => {
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                ],
            },
            value: {
                rows: [
                    { id: 'c', name: 'c0' },
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['c', 'a', 'b']);
    });

    it('moves only the rows whose position changed, keeping every other row element', () => {
        const stayA: Row = { id: 'a', name: 'a0' };
        const stayB: Row = { id: 'b', name: 'b0' };
        const doc: Doc = { slot: { rows: [stayA, stayB, { id: 'c', name: 'c0' }] } };
        const before = {
            rows: [
                { id: 'a', name: 'a0' },
                { id: 'b', name: 'b0' },
                { id: 'c', name: 'c0' },
            ],
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: before,
            value: {
                rows: [
                    { id: 'c', name: 'c0' },
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        });

        // Moving `c` to the front leaves `a` and `b` in the same relative
        // order, so only `c` is relocated. The other two keep their element —
        // which is what carries a concurrent peer edit through the merge.
        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['c', 'a', 'b']);
        expect(slotOf(doc).rows[1]).toBe(stayA);
        expect(slotOf(doc).rows[2]).toBe(stayB);
    });

    it('reorders correctly when a row is added in the same write', () => {
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
            value: {
                rows: [
                    { id: 'b', name: 'b0' },
                    { id: 'new', name: 'new0' },
                    { id: 'a', name: 'a0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['b', 'new', 'a']);
    });

    it('reorders correctly when the collection is fully reversed', () => {
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                    { id: 'd', name: 'd0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                    { id: 'd', name: 'd0' },
                ],
            },
            value: {
                rows: [
                    { id: 'd', name: 'd0' },
                    { id: 'c', name: 'c0' },
                    { id: 'b', name: 'b0' },
                    { id: 'a', name: 'a0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['d', 'c', 'b', 'a']);
    });

    it('keeps a reordered collections foreign row in place', () => {
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'quarantined', name: 'unreadable' },
                    { id: 'b', name: 'b0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
            value: {
                rows: [
                    { id: 'b', name: 'b0' },
                    { id: 'a', name: 'a0' },
                ],
            },
        });

        const ids = slotOf(doc).rows.map((row) => row.id);
        expect(ids).toContain('quarantined');
        expect(ids.indexOf('b')).toBeLessThan(ids.indexOf('a'));
    });

    it('does not re-create a map key the document dropped while the writer carries it unchanged', () => {
        const doc: Doc = {
            slot: {
                notesByClipId: {
                    'clip-kept': [{ id: 'n1', name: 'n' }],
                },
            },
        };

        // The writer's whole-state write edits `clip-kept` and carries
        // `clip-peer-deleted` exactly as its base had it. The key's absence
        // from the document is a peer's concurrent deletion of the map entry —
        // a change this write never saw and owns no delta on — so the flush
        // must not resurrect the deleted clip's notes one container up from
        // the row-membership law.
        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                notesByClipId: {
                    'clip-kept': [{ id: 'n1', name: 'n' }],
                    'clip-peer-deleted': [{ id: 'n2', name: 'n' }],
                },
            },
            value: {
                notesByClipId: {
                    'clip-kept': [{ id: 'n1', name: 'n-edited' }],
                    'clip-peer-deleted': [{ id: 'n2', name: 'n' }],
                },
            },
        });

        const notes = (doc.slot as { notesByClipId: Record<string, unknown> }).notesByClipId;
        expect(Object.keys(notes)).toStrictEqual(['clip-kept']);
        expect(notes['clip-kept']).toStrictEqual([{ id: 'n1', name: 'n-edited' }]);
    });

    it('still inserts a genuinely new map key the base never carried', () => {
        const doc: Doc = {
            slot: {
                notesByClipId: {
                    'clip-kept': [{ id: 'n1', name: 'n' }],
                },
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                notesByClipId: {
                    'clip-kept': [{ id: 'n1', name: 'n' }],
                },
            },
            value: {
                notesByClipId: {
                    'clip-kept': [{ id: 'n1', name: 'n' }],
                    'clip-added': [{ id: 'n2', name: 'n' }],
                },
            },
        });

        expect(Object.keys((doc.slot as { notesByClipId: Record<string, unknown> }).notesByClipId)).toStrictEqual([
            'clip-kept',
            'clip-added',
        ]);
    });

    it('keeps the document order when the writer owns no order delta', () => {
        // The writer edited `a` in place; its base order equals its desired
        // order. A peer has since dragged `c` to the front, so the document
        // holds [c, a, b] — an order this write never saw and must not undo.
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'c', name: 'c0' },
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                ],
            },
            value: {
                rows: [
                    { id: 'a', name: 'a1' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['c', 'a', 'b']);
        expect(slotOf(doc).rows.find((row) => row.id === 'a')?.name).toBe('a1');
    });

    it('applies the writers ordering when it differs from the base order even against a peer reorder', () => {
        // Base [a, b, c]; the writer reordered to [b, c, a]; a peer
        // concurrently dragged `c` to the front. The writer owns a genuine
        // order delta, so its full placement applies.
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'c', name: 'c0' },
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                ],
            },
            value: {
                rows: [
                    { id: 'b', name: 'b0' },
                    { id: 'c', name: 'c0' },
                    { id: 'a', name: 'a0' },
                ],
            },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['b', 'c', 'a']);
    });

    it('removes a record field the writer saw and dropped, and keeps one it never saw', () => {
        const doc: Doc = {
            slot: {
                notesByClipId: {
                    'clip-seen': [{ id: 'n1', name: 'n' }],
                    'clip-unseen': [{ id: 'n2', name: 'n' }],
                },
            },
        };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { notesByClipId: { 'clip-seen': [{ id: 'n1', name: 'n' }] } },
            value: { notesByClipId: {} },
        });

        const notes = (doc.slot as { notesByClipId: Record<string, unknown> }).notesByClipId;
        expect(Object.keys(notes)).toStrictEqual(['clip-unseen']);
    });

    it('assigns the whole slot when the document has no value for it yet', () => {
        const doc: Doc = {};

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: null,
            value: { rows: [{ id: 'a', name: 'a0' }] },
        });

        expect(slotOf(doc).rows).toStrictEqual([{ id: 'a', name: 'a0' }]);
    });

    it('lands a nested seed under an unchanged slot value the snapshot provably lacked', () => {
        // The whole-slot write is a deferred baseline re-flushed unchanged: it
        // carries no delta of this writer's own, so the slot's value stands.
        // The seed `x` is different — the snapshot taken beside the base says
        // no document ever held it, so only the cache knows it, and skipping
        // would strand it outside the document for the next projection to
        // erase (#4962 review, reconcileCrdtSlot thread).
        const doc: Doc = { slot: { a: 1 } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { a: 1, x: 2 },
            value: { a: 1, x: 2 },
            documentPresence: { slot: { a: 1 } },
        });

        expect(doc.slot).toEqual({ a: 1, x: 2 });
    });

    it('keeps a nested key the snapshot held deleted under an unchanged slot value', () => {
        // The control for the seed landing above: the same unchanged write,
        // but here the snapshot proves the document held `y` when the base was
        // captured. Its absence is a peer's newer deletion and the unchanged
        // write owns no delta on it — the snapshot decides, at depth as at the
        // slot itself.
        const doc: Doc = { slot: { a: 1 } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { a: 1, y: 3 },
            value: { a: 1, y: 3 },
            documentPresence: { slot: { a: 1, y: 3 } },
        });

        expect(doc.slot).toEqual({ a: 1 });
    });

    it('lands a base-carried row under an unchanged slot when the snapshot lacked it', () => {
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [{ id: 'seed', name: 's0' }] },
            value: { rows: [{ id: 'seed', name: 's0' }] },
            documentPresence: { slot: { rows: [] } },
        });

        expect(slotOf(doc).rows.map((row) => row.id)).toStrictEqual(['seed']);
    });

    it('keeps a base-carried row deleted under an unchanged slot when the snapshot held it', () => {
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [{ id: 'peer', name: 'p0' }] },
            value: { rows: [{ id: 'peer', name: 'p0' }] },
            documentPresence: { slot: { rows: [{ id: 'peer', name: 'p0' }] } },
        });

        expect(slotOf(doc).rows).toStrictEqual([]);
    });
});

type AutomergeSlotDoc = { slot: { rows: Row[]; title?: string } };

/**
 * Reconciles inside a real Automerge `change()`, where every list read goes
 * through a proxy and the WASM document rather than a plain array.
 */
function reconcileInAutomerge(input: {
    initial: AutomergeSlotDoc;
    baseValue: unknown;
    value: unknown;
    documentPresence?: CrdtSlotPresence;
}): AutomergeSlotDoc {
    const initial = from<AutomergeSlotDoc>(structuredClone(input.initial));
    return change(initial, (draft) => {
        reconcileCrdtSlot({
            doc: draft,
            key: 'slot',
            baseValue: input.baseValue,
            value: input.value,
            documentPresence: input.documentPresence,
        });
    });
}

function plainRows(doc: AutomergeSlotDoc): Row[] {
    return structuredClone(doc.slot.rows);
}

/** mulberry32: a small seeded generator so a failing case replays exactly. */
function createRandom(seed: number): () => number {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

type RowScenario = { base: Row[]; desired: Row[] };

function randomScenario(seed: number): RowScenario {
    const random = createRandom(seed);
    const pick = (limit: number): number => Math.floor(random() * limit);
    let nextId = 0;
    const freshRow = (): Row => {
        nextId += 1;
        return { id: `r${nextId}`, name: `n${nextId}` };
    };

    const base = Array.from({ length: pick(61) }, freshRow);
    const desired = structuredClone(base);
    const operations = 1 + pick(8);
    for (let step = 0; step < operations; step += 1) {
        const operation = pick(4);
        if (operation === 0 || desired.length === 0) {
            desired.splice(pick(desired.length + 1), 0, freshRow());
        } else if (operation === 1) {
            desired.splice(pick(desired.length), 1);
        } else if (operation === 2) {
            const row = desired[pick(desired.length)];
            if (row) {
                row.name = `${row.name}-edit${step}`;
                row.beat = pick(16);
            }
        } else {
            const [moved] = desired.splice(pick(desired.length), 1);
            if (moved) {
                desired.splice(pick(desired.length + 1), 0, moved);
            }
        }
    }
    return { base, desired };
}

describe('reconcileCrdtSlot placement against a live Automerge list', () => {
    it('converges a single writer onto its desired list after random inserts, removals, edits and reorders', () => {
        for (let index = 0; index < 200; index += 1) {
            const { base, desired } = randomScenario(0x5eed + index);
            const result = reconcileInAutomerge({
                initial: { slot: { rows: base } },
                baseValue: { rows: base },
                value: { rows: desired },
            });

            expect({ scenario: index, rows: plainRows(result) }).toStrictEqual({ scenario: index, rows: desired });
        }
    });

    it('places rows inserted between and after pinned rows at their desired positions', () => {
        const result = reconcileInAutomerge({
            initial: {
                slot: {
                    rows: [
                        { id: 'a', name: 'a0' },
                        { id: 'b', name: 'b0' },
                    ],
                },
            },
            baseValue: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
            value: {
                rows: [
                    { id: 'x', name: 'x0' },
                    { id: 'a', name: 'a0' },
                    { id: 'y', name: 'y0' },
                    { id: 'b', name: 'b0' },
                    { id: 'z', name: 'z0' },
                ],
            },
        });

        expect(plainRows(result).map((row) => row.id)).toStrictEqual(['x', 'a', 'y', 'b', 'z']);
    });

    it('keeps the order a peer reordered into while the writer appends rows and edits one', () => {
        // Base [A, B, C, D]; a peer has since reordered the document to
        // [D, B, C, A]. The writer appends E and F and edits C, so its
        // placement applies over a non-monotone set of pinned rows.
        const result = reconcileInAutomerge({
            initial: {
                slot: {
                    rows: [
                        { id: 'D', name: 'D0' },
                        { id: 'B', name: 'B0' },
                        { id: 'C', name: 'C0' },
                        { id: 'A', name: 'A0' },
                    ],
                },
            },
            baseValue: {
                rows: [
                    { id: 'A', name: 'A0' },
                    { id: 'B', name: 'B0' },
                    { id: 'C', name: 'C0' },
                    { id: 'D', name: 'D0' },
                ],
            },
            value: {
                rows: [
                    { id: 'A', name: 'A0' },
                    { id: 'B', name: 'B0' },
                    { id: 'C', name: 'C1' },
                    { id: 'D', name: 'D0' },
                    { id: 'E', name: 'E0' },
                    { id: 'F', name: 'F0' },
                ],
            },
        });

        // Only B and C are already in the writer's relative order, so they
        // stay pinned and A and D are removed and re-inserted around them.
        expect(plainRows(result)).toStrictEqual([
            { id: 'A', name: 'A0' },
            { id: 'B', name: 'B0' },
            { id: 'C', name: 'C1' },
            { id: 'D', name: 'D0' },
            { id: 'E', name: 'E0' },
            { id: 'F', name: 'F0' },
        ]);
    });

    it('keeps the peer order while re-inserting a peer-deleted row the writer edited', () => {
        // The writer carries no order delta, so every row it sees is pinned in
        // the document's own order, and the re-inserted `C` lands after the
        // previously placed row.
        const result = reconcileInAutomerge({
            initial: {
                slot: {
                    rows: [
                        { id: 'D', name: 'D0' },
                        { id: 'A', name: 'A0' },
                        { id: 'B', name: 'B0' },
                    ],
                },
            },
            baseValue: {
                rows: [
                    { id: 'A', name: 'A0' },
                    { id: 'B', name: 'B0' },
                    { id: 'C', name: 'C0' },
                    { id: 'D', name: 'D0' },
                ],
            },
            value: {
                rows: [
                    { id: 'A', name: 'A0' },
                    { id: 'B', name: 'B0' },
                    { id: 'C', name: 'C1' },
                    { id: 'D', name: 'D0' },
                ],
            },
        });

        expect(plainRows(result)).toStrictEqual([
            { id: 'D', name: 'D0' },
            { id: 'A', name: 'A0' },
            { id: 'B', name: 'B0' },
            { id: 'C', name: 'C1' },
        ]);
    });
});

describe('unchanged captured subtree access', () => {
    it('does not skip a record whose base contains an omitted undefined own field', () => {
        const doc: Doc = { slot: { nested: { retained: 1, omitted: 'old' }, title: 'before' } };
        const base = { nested: { retained: 1, omitted: undefined }, title: 'before' };
        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: base,
            value: { nested: { retained: 1 }, title: 'after' },
            documentPresence: { slot: { nested: { retained: 1 }, title: 'before' } },
        });
        expect(doc.slot).toEqual({ nested: { retained: 1 }, title: 'after' });
    });

    it('does not read a complete unchanged subtree from the live Automerge draft', () => {
        const slot = { rows: [{ id: 'a', name: 'a' }], title: 'before' };
        let reads = 0;
        const initial = from<Doc>({ slot });
        const result = change(initial, (draft) => {
            const liveSlot = draft.slot;
            if (typeof liveSlot !== 'object' || liveSlot === null) {
                throw new Error('Missing slot');
            }
            const counted = new Proxy(liveSlot, {
                get(target, key, receiver) {
                    if (key === 'rows') {
                        reads += 1;
                    }
                    return Reflect.get(target, key, receiver);
                },
            });
            reconcileCrdtSlot({
                doc: { slot: counted },
                key: 'slot',
                baseValue: slot,
                value: { ...slot, title: 'after' },
                documentPresence: { slot },
            });
        });
        expect(reads).toBe(0);
        expect((result.slot as typeof slot).title).toBe('after');
    });

    it('keeps every base check active when trustedJsonDesiredAndPresence is enabled', () => {
        const cases: Array<{ label: string; buildBase: () => unknown; desired: unknown }> = [
            {
                label: 'omitted undefined own field',
                buildBase: () => ({ retained: 1, omitted: undefined }),
                desired: { retained: 1 },
            },
            {
                label: 'getter property',
                buildBase: () => {
                    const obj: Record<string, unknown> = {};
                    Object.defineProperty(obj, 'value', { enumerable: true, get: () => 1 });
                    return obj;
                },
                desired: { value: 1 },
            },
            {
                label: 'symbol key',
                buildBase: () => ({ value: 1, [Symbol('meta')]: true }),
                desired: { value: 1 },
            },
            {
                label: 'non-enumerable property',
                buildBase: () => {
                    const obj: Record<string, unknown> = { value: 1 };
                    Object.defineProperty(obj, 'hidden', { enumerable: false, value: 2 });
                    return obj;
                },
                desired: { value: 1 },
            },
            {
                label: 'same-key-count non-enumerable property',
                buildBase: () => {
                    const obj: Record<string, unknown> = {};
                    Object.defineProperty(obj, 'value', { enumerable: false, value: 1 });
                    return obj;
                },
                desired: { value: 1 },
            },
            {
                label: 'null-prototype record',
                buildBase: () => {
                    const obj = Object.create(null) as Record<string, unknown>;
                    obj.value = 1;
                    return obj;
                },
                desired: { value: 1 },
            },
            {
                label: 'sparse array with extra property',
                buildBase: () => {
                    const list: unknown[] = [];
                    list[1] = 2;
                    (list as unknown as { extra: boolean }).extra = true;
                    return list;
                },
                desired: [null, 2],
            },
            {
                label: 'signed zero (-0 vs 0)',
                buildBase: () => ({ value: -0 }),
                desired: { value: 0 },
            },
            {
                label: 'extra array property',
                buildBase: () => {
                    const list = [1, 2];
                    (list as unknown as { extra: boolean }).extra = true;
                    return list;
                },
                desired: [1, 2],
            },
        ];

        for (const testCase of cases) {
            let reads = 0;
            const jsonDesired = structuredClone(testCase.desired);
            const jsonPresence = structuredClone(testCase.desired);
            const countedDoc = new Proxy<Doc>(
                { slot: structuredClone(testCase.desired) },
                {
                    get(target, key, receiver) {
                        if (key === 'slot') {
                            reads += 1;
                        }
                        return Reflect.get(target, key, receiver);
                    },
                }
            );
            reconcileCrdtSlot({
                doc: countedDoc,
                key: 'slot',
                baseValue: testCase.buildBase(),
                value: jsonDesired,
                documentPresence: { slot: jsonPresence },
                trustedJsonDesiredAndPresence: true,
            });
            expect(reads, testCase.label).toBeGreaterThan(0);
        }
    });
});

describe('reconcileCrdtSlot cost against a large live Automerge list', () => {
    const rowCount = 3000;
    const budgetMs = 3000;
    const testTimeoutMs = 20_000;

    const largeRows = (): Row[] =>
        Array.from({ length: rowCount }, (_, index) => ({ id: `row-${index}`, name: `name-${index}`, beat: index }));

    it(
        'appends rows to a list of thousands without rescanning the live list per row',
        () => {
            const rows = largeRows();
            const appended: Row[] = [
                ...rows,
                { id: 'extra-0', name: 'extra-0' },
                { id: 'extra-1', name: 'extra-1' },
                { id: 'extra-2', name: 'extra-2' },
            ];

            const startedAt = performance.now();
            const result = reconcileInAutomerge({
                initial: { slot: { rows } },
                baseValue: { rows },
                value: { rows: appended },
            });
            const elapsedMs = performance.now() - startedAt;

            expect(plainRows(result).map((row) => row.id)).toStrictEqual(appended.map((row) => row.id));
            expect(elapsedMs).toBeLessThan(budgetMs);
        },
        testTimeoutMs
    );

    it(
        'edits a small key beside an unchanged list of thousands without walking that list per row',
        () => {
            const rows = largeRows();
            const slot = { rows, title: 'before' };

            const startedAt = performance.now();
            const result = reconcileInAutomerge({
                initial: { slot },
                baseValue: slot,
                value: { rows, title: 'after' },
                documentPresence: { slot },
            });
            const elapsedMs = performance.now() - startedAt;

            expect(result.slot.title).toBe('after');
            expect(result.slot.rows).toHaveLength(rowCount);
            expect(elapsedMs).toBeLessThan(budgetMs);
        },
        testTimeoutMs
    );
});

type FractionPayload = {
    entry: number;
    nested: { unwrapped: number; signedZero: number; ordinary: number; integer: number };
    curve: number[];
};
type FractionRow = FractionPayload & { id: string; name: string };
type FractionSlot = { rows: FractionRow[]; payload?: FractionPayload | number; values?: number[] };
type FractionDocument = Record<string, unknown> & { slot: FractionSlot };
const exactFraction = 0.9999999999999999;
function fractionPayload(entry: number): FractionPayload {
    return {
        entry,
        nested: { unwrapped: entry, signedZero: -0, ordinary: 0.3, integer: 7 },
        curve: [entry, -0, 0.3, 7],
    };
}
function fractionRow(id: string, entry = 0.25): FractionRow {
    return { ...fractionPayload(entry), id, name: id };
}
function expectExactFraction(payload: FractionPayload): void {
    expect(payload).toStrictEqual(fractionPayload(exactFraction));
    expect(Object.is(payload.nested.signedZero, -0)).toBe(true);
    expect(Object.is(payload.curve[1], -0)).toBe(true);
}

describe('reconcileCrdtSlot exact fractions in accepted composite writes', () => {
    it.each([
        'new nested map',
        'replacement map',
        'replacement primitive array',
        'new entity row',
        'reordered entity row',
    ] as const)('retains source-sized fractions through %s and binary reopen without rewriting peers', (route) => {
        const base: FractionSlot = {
            rows: [fractionRow('a'), fractionRow('b'), fractionRow('owned'), fractionRow('peer')],
        };
        if (route === 'replacement map') {
            base.payload = 9;
        }
        if (route === 'replacement primitive array') {
            base.values = [2, 3];
        }
        let document = from<FractionDocument>({ slot: base });
        // A peer's scalar publication is exact and newer than this writer's base.
        document = change(document, (draft) => {
            draft.slot.rows[3]!.entry = exactFraction;
            if (route === 'reordered entity row') {
                draft.slot.rows[2]!.entry = exactFraction;
                draft.slot.rows[2]!.nested.unwrapped = exactFraction;
                draft.slot.rows[2]!.curve[0] = exactFraction;
            }
        });
        const peerId = getObjectId(document.slot.rows[3]);
        const aId = getObjectId(document.slot.rows[0]);
        const bId = getObjectId(document.slot.rows[1]);
        const movedId = getObjectId(document.slot.rows[2]);
        const expectedPeer = { ...fractionRow('peer'), entry: exactFraction };
        const desired = structuredClone(base);
        if (route === 'new nested map' || route === 'replacement map') {
            desired.payload = fractionPayload(exactFraction);
        }
        if (route === 'replacement primitive array') {
            desired.values = [exactFraction, -0, 0.3, 7];
        }
        if (route === 'new entity row') {
            desired.rows.push(fractionRow('new', exactFraction));
        }
        if (route === 'reordered entity row') {
            base.rows[2] = fractionRow('owned', exactFraction);
            desired.rows = [
                fractionRow('owned', exactFraction),
                fractionRow('a'),
                fractionRow('b'),
                fractionRow('peer'),
            ];
        }
        document = change(document, (draft) => {
            reconcileCrdtSlot({ doc: draft, key: 'slot', baseValue: base, value: desired });
        });
        for (const current of [document, load<FractionDocument>(save(document))]) {
            const peer = current.slot.rows.find((row) => row.id === 'peer');
            expect(peer).toStrictEqual(expectedPeer);
            expect(getObjectId(peer)).toBe(peerId);
            expect(getObjectId(current.slot.rows.find((row) => row.id === 'a'))).toBe(aId);
            expect(getObjectId(current.slot.rows.find((row) => row.id === 'b'))).toBe(bId);
            if (route === 'new nested map' || route === 'replacement map') {
                const payload = current.slot.payload;
                if (!payload || typeof payload === 'number') {
                    throw new Error('Expected the authored composite');
                }
                expectExactFraction(payload);
            } else if (route === 'replacement primitive array') {
                expect(current.slot.values).toStrictEqual([exactFraction, -0, 0.3, 7]);
                expect(Object.is(current.slot.values?.[1], -0)).toBe(true);
            } else {
                const id = route === 'new entity row' ? 'new' : 'owned';
                const row = current.slot.rows.find((candidate) => candidate.id === id)!;
                expectExactFraction({ entry: row.entry, nested: row.nested, curve: row.curve });
                if (route === 'reordered entity row') {
                    expect(current.slot.rows.map((candidate) => candidate.id)).toEqual(['owned', 'a', 'b', 'peer']);
                    expect(getObjectId(row)).not.toBe(movedId);
                }
            }
        }
    });
    it('keeps an immutable intended composite untouched on a plain storage port', () => {
        const payload = fractionPayload(exactFraction);
        Object.freeze(payload.nested);
        Object.freeze(payload.curve);
        Object.freeze(payload);
        const doc: Doc = {};
        reconcileCrdtSlot({ doc, key: 'slot', baseValue: null, value: payload });
        expect(doc.slot).toBe(payload);
        expectExactFraction(payload);
    });
    it('retains an edited owned row identity and a newer peer tuple when only one scalar changed', () => {
        const base: FractionSlot = { rows: [fractionRow('owned'), fractionRow('peer')] };
        let document = from<FractionDocument>({ slot: base });
        document = change(document, (draft) => {
            draft.slot.rows[1]!.entry = exactFraction;
        });
        const ownedId = getObjectId(document.slot.rows[0]);
        const peerId = getObjectId(document.slot.rows[1]);
        const desired: FractionSlot = {
            rows: [{ ...fractionRow('owned'), entry: exactFraction }, fractionRow('peer')],
        };
        document = change(document, (draft) => {
            reconcileCrdtSlot({ doc: draft, key: 'slot', baseValue: base, value: desired });
        });
        for (const current of [document, load<FractionDocument>(save(document))]) {
            expect(current.slot.rows.map((row) => row.entry)).toEqual([exactFraction, exactFraction]);
            expect(getObjectId(current.slot.rows[0])).toBe(ownedId);
            expect(getObjectId(current.slot.rows[1])).toBe(peerId);
            expect(Object.is(current.slot.rows[0]!.nested.signedZero, -0)).toBe(true);
            expect(Object.is(current.slot.rows[1]!.curve[1], -0)).toBe(true);
        }
    });
});

type LargeNumberPayload = {
    entry: number;
    control: number;
    nested: { boundary: number; aboveI64: number };
    curve: number[];
};
type LargeNumberRow = LargeNumberPayload & { id: string; name: string };
type LargeNumberSlot = {
    rows: LargeNumberRow[];
    scalar?: number;
    payload?: LargeNumberPayload | number;
    values?: number[];
};
type LargeNumberDocument = Record<string, unknown> & { slot: LargeNumberSlot };

const maxSafeControl = Number.MAX_SAFE_INTEGER - 1;
const maxSafeBoundary = Number.MAX_SAFE_INTEGER;
const wideAboveSafe = 440 * 2 ** 45;
const wideAboveI64 = 440 * 2 ** 58;
const largeNumberValues = [maxSafeControl, maxSafeBoundary, wideAboveSafe, wideAboveI64] as const;

function largeNumberPayload(): LargeNumberPayload {
    return {
        entry: wideAboveSafe,
        control: maxSafeControl,
        nested: { boundary: maxSafeBoundary, aboveI64: wideAboveI64 },
        curve: [...largeNumberValues],
    };
}

function largeNumberRow(id: string, payload = largeNumberPayload()): LargeNumberRow {
    return { ...payload, id, name: id };
}

function expectExactLargeNumber(actual: unknown, expected: number): void {
    expect(typeof actual).toBe('number');
    expect(Object.is(actual, expected)).toBe(true);
}

function expectExactLargeNumberPayload(payload: LargeNumberPayload): void {
    expectExactLargeNumber(payload.entry, wideAboveSafe);
    expectExactLargeNumber(payload.control, maxSafeControl);
    expectExactLargeNumber(payload.nested.boundary, maxSafeBoundary);
    expectExactLargeNumber(payload.nested.aboveI64, wideAboveI64);
    expect(payload.curve).toHaveLength(largeNumberValues.length);
    for (const [index, expected] of largeNumberValues.entries()) {
        expectExactLargeNumber(payload.curve[index], expected);
    }
    expect(() => JSON.stringify(payload)).not.toThrow();
}

type LargeNumberRoute = 'replacement primitive array' | 'new nested map' | 'new entity row' | 'reordered entity row';

function expectExactLargeNumberValues(values: number[] | undefined): void {
    expect(values).toHaveLength(largeNumberValues.length);
    for (const [index, expected] of largeNumberValues.entries()) {
        expectExactLargeNumber(values?.[index], expected);
    }
}

function expectLargeNumberRouteResult(route: LargeNumberRoute, current: LargeNumberDocument): void {
    if (route === 'replacement primitive array') {
        expectExactLargeNumberValues(current.slot.values);
        return;
    }
    if (route === 'new nested map') {
        const payload = current.slot.payload;
        if (!payload || typeof payload === 'number') {
            throw new Error('Expected the authored composite');
        }
        expectExactLargeNumberPayload(payload);
        return;
    }
    const id = route === 'new entity row' ? 'new' : 'owned';
    const row = current.slot.rows.find((candidate) => candidate.id === id)!;
    expectExactLargeNumberPayload({
        entry: row.entry,
        control: row.control,
        nested: row.nested,
        curve: row.curve,
    });
}

describe('reconcileCrdtSlot large integers as Float64 scalars', () => {
    it.each(['replacement primitive array', 'new nested map', 'new entity row', 'reordered entity row'] as const)(
        'retains exact JS numbers >= MAX_SAFE_INTEGER through %s and binary reopen',
        (route) => {
            const neutralPayload: LargeNumberPayload = {
                entry: 440,
                control: 1,
                nested: { boundary: 2, aboveI64: 3 },
                curve: [440],
            };
            const base: LargeNumberSlot = {
                rows: [
                    largeNumberRow('a', neutralPayload),
                    largeNumberRow('b', neutralPayload),
                    largeNumberRow('owned', neutralPayload),
                ],
            };
            if (route === 'replacement primitive array') {
                base.values = [440, 880];
            }
            let document = from<LargeNumberDocument>({ slot: base });
            const desired = structuredClone(base);
            if (route === 'replacement primitive array') {
                desired.values = [...largeNumberValues];
            }
            if (route === 'new nested map') {
                desired.payload = largeNumberPayload();
            }
            if (route === 'new entity row') {
                desired.rows.push(largeNumberRow('new'));
            }
            if (route === 'reordered entity row') {
                const movedPayload = largeNumberPayload();
                const movedBase = structuredClone(base);
                movedBase.rows[2] = largeNumberRow('owned', movedPayload);
                document = change(document, (draft) => {
                    reconcileCrdtSlot({ doc: draft, key: 'slot', baseValue: base, value: movedBase });
                });
                base.rows[2] = largeNumberRow('owned', movedPayload);
                desired.rows = [
                    largeNumberRow('owned', movedPayload),
                    largeNumberRow('a', neutralPayload),
                    largeNumberRow('b', neutralPayload),
                ];
            }
            document = change(document, (draft) => {
                reconcileCrdtSlot({ doc: draft, key: 'slot', baseValue: base, value: desired });
            });
            for (const current of [document, load<LargeNumberDocument>(save(document))]) {
                expect(() => JSON.stringify(current)).not.toThrow();
                expectLargeNumberRouteResult(route, current);
            }
        }
    );

    it.each([...largeNumberValues, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER - 1, -(440 * 2 ** 58)])(
        'retains exact JS number %s through a direct scalar field write on a live Automerge draft',
        (expected) => {
            const base: LargeNumberSlot = { rows: [], scalar: 0 };
            let document = from<LargeNumberDocument>({ slot: base });
            document = change(document, (draft) => {
                reconcileCrdtSlot({
                    doc: draft,
                    key: 'slot',
                    baseValue: base,
                    value: { rows: [], scalar: expected },
                });
            });
            for (const current of [document, load<LargeNumberDocument>(save(document))]) {
                expectExactLargeNumber(current.slot.scalar, expected);
                expect(() => JSON.stringify(current)).not.toThrow();
            }
        }
    );

    it('keeps raw JS numbers on a plain storage port for composite and direct scalar writes', () => {
        const payload = largeNumberPayload();
        Object.freeze(payload.nested);
        Object.freeze(payload.curve);
        Object.freeze(payload);
        const doc: Doc = {};

        reconcileCrdtSlot({ doc, key: 'slot', baseValue: null, value: payload });
        expect(doc.slot).toBe(payload);
        expectExactLargeNumberPayload(payload);

        reconcileCrdtSlot({ doc, key: 'scalar', baseValue: 0, value: wideAboveI64 });
        expectExactLargeNumber(doc.scalar, wideAboveI64);
    });

    it('keeps raw JS numbers when a non-Automerge container clones assigned composites', () => {
        const payload = largeNumberPayload();
        const backing: Doc = {};
        const cloningDoc = new Proxy(backing, {
            set(target, prop, value, receiver) {
                const stored = typeof value === 'object' && value !== null ? structuredClone(value) : value;
                return Reflect.set(target, prop, stored, receiver);
            },
        });

        reconcileCrdtSlot({ doc: cloningDoc, key: 'slot', baseValue: null, value: payload });

        expect(backing.slot).not.toBe(payload);
        expectExactLargeNumberPayload(backing.slot as LargeNumberPayload);
    });
});

type MixRow = { id: string; name: string; settings: { pan: number; gain: number } };
type MixSlot = { rows: MixRow[] };

/** A fresh copy of `row` whose own keys, and its nested record's, are in reverse order. */
function rebuildInReverseKeyOrder(row: MixRow): MixRow {
    const settings = Object.fromEntries(Object.entries(row.settings).reverse()) as MixRow['settings'];
    return Object.fromEntries(Object.entries({ ...row, settings }).reverse()) as MixRow;
}

/** A fresh copy of `row` whose nested record's keys are in reverse order. */
function rebuildNestedInReverseKeyOrder(row: MixRow): MixRow {
    const settings = Object.fromEntries(Object.entries(row.settings).reverse()) as MixRow['settings'];
    return { ...row, settings };
}

describe('reconcileCrdtSlot authorship ignores record key order', () => {
    it.each([
        { rebuilt: 'the row and its nested record', rebuild: rebuildInReverseKeyOrder, captured: true },
        { rebuilt: 'only its nested record', rebuild: rebuildNestedInReverseKeyOrder, captured: true },
        { rebuilt: 'the row and its nested record', rebuild: rebuildInReverseKeyOrder, captured: false },
    ])(
        'keeps a peer-deleted row the writer rebuilt unchanged ($rebuilt in another key order, snapshot captured: $captured)',
        ({ rebuild, captured }) => {
            const seeded = from<{ slot: MixSlot }>({
                slot: {
                    rows: [
                        { id: 'A', name: 'a0', settings: { pan: 0, gain: 1 } },
                        { id: 'B', name: 'b0', settings: { pan: 0.5, gain: 0.25 } },
                    ],
                },
            });
            // The writer's base is what it last read of the document.
            const base = structuredClone(seeded.slot);
            const peerDeleted = change(seeded, (draft) => {
                draft.slot.rows.splice(0, 1);
            });
            const [baseA, baseB] = base.rows;
            const rebuiltA = rebuild(baseA!);
            expect(rebuiltA).toStrictEqual(baseA);
            expect(JSON.stringify(rebuiltA)).not.toBe(JSON.stringify(baseA));
            const added: MixRow = { id: 'C', name: 'c0', settings: { pan: 1, gain: 0.5 } };

            const result = change(peerDeleted, (draft) => {
                reconcileCrdtSlot({
                    doc: draft,
                    key: 'slot',
                    baseValue: base,
                    value: { rows: [rebuiltA, rebuild(baseB!), added] },
                    documentPresence: captured ? { slot: base } : undefined,
                });
            });

            expect(structuredClone(result.slot.rows)).toStrictEqual([baseB, added]);
        }
    );

    it('still re-inserts a peer-deleted row the writer edited, whatever its key order', () => {
        const seeded = from<{ slot: MixSlot }>({
            slot: {
                rows: [
                    { id: 'A', name: 'a0', settings: { pan: 0, gain: 1 } },
                    { id: 'B', name: 'b0', settings: { pan: 0.5, gain: 0.25 } },
                ],
            },
        });
        const base = structuredClone(seeded.slot);
        const peerDeleted = change(seeded, (draft) => {
            draft.slot.rows.splice(0, 1);
        });
        const editedA = rebuildInReverseKeyOrder({ ...base.rows[0]!, settings: { pan: 0, gain: 0.75 } });

        const result = change(peerDeleted, (draft) => {
            reconcileCrdtSlot({
                doc: draft,
                key: 'slot',
                baseValue: base,
                value: { rows: [editedA, base.rows[1]] },
                documentPresence: { slot: base },
            });
        });

        expect(structuredClone(result.slot.rows)).toStrictEqual([editedA, base.rows[1]]);
    });
});

type LooseRow = { id: string } & { [field: string]: unknown };

type PeerDeletionCase = {
    /** The writer's base `A`: the store's own raw value. */
    baseA: LooseRow;
    /** What the document stores for that base `A`. */
    storedA: LooseRow;
    /** The writer's desired `A`. */
    desiredA: LooseRow;
};

/**
 * Reconciles a write whose base holds rows `A` and `B` after a peer deleted
 * `A`, and returns the ids left.
 */
function reconcileOverPeerDeletion({ baseA, storedA, desiredA }: PeerDeletionCase): string[] {
    const baseB: LooseRow = { id: 'B', name: 'b0' };
    const stored = { rows: [storedA, baseB] };
    const peerDeleted = change(from<{ slot: { rows: LooseRow[] } }>({ slot: structuredClone(stored) }), (draft) => {
        draft.slot.rows.splice(0, 1);
    });

    const result = change(peerDeleted, (draft) => {
        reconcileCrdtSlot({
            doc: draft,
            key: 'slot',
            baseValue: { rows: [baseA, baseB] },
            value: { rows: [desiredA, { id: 'B', name: 'b0' }] },
            documentPresence: { slot: stored },
        });
    });

    return result.slot.rows.map((row) => row.id);
}

/** `[ , 1]`: an array whose first index holds nothing at all. */
function holeThenOne(): number[] {
    const marks: number[] = [];
    marks[1] = 1;
    return marks;
}

const editedOn = new Date(Date.UTC(2026, 0, 2));

describe('reconcileCrdtSlot authorship compares rows as the document stores them', () => {
    it.each([
        {
            holding: 'a nested NaN',
            baseA: { id: 'A', level: { peak: Number.NaN } },
            storedA: { id: 'A', level: { peak: null } },
        },
        {
            holding: 'a nested Infinity',
            baseA: { id: 'A', level: { peak: Number.POSITIVE_INFINITY } },
            storedA: { id: 'A', level: { peak: null } },
        },
        {
            holding: 'an undefined array element',
            baseA: { id: 'A', marks: [1, undefined, 3] },
            storedA: { id: 'A', marks: [1, null, 3] },
        },
        { holding: 'an array hole', baseA: { id: 'A', marks: holeThenOne() }, storedA: { id: 'A', marks: [null, 1] } },
        {
            holding: 'a Date',
            baseA: { id: 'A', edited: editedOn },
            storedA: { id: 'A', edited: editedOn.toISOString() },
        },
    ])(
        'keeps a peer-deleted row whose raw base holds $holding and the writer rebuilt it unchanged',
        ({ baseA, storedA }) => {
            expect(reconcileOverPeerDeletion({ baseA, storedA, desiredA: structuredClone(storedA) })).toStrictEqual([
                'B',
            ]);
        }
    );

    it.each([
        {
            side: 'rebuilt row',
            baseA: { id: 'A', name: 'a0' },
            storedA: { id: 'A', name: 'a0' },
            desiredA: { id: 'A', name: 'a0', note: undefined },
        },
        {
            side: 'base row',
            baseA: { id: 'A', name: 'a0', note: undefined },
            storedA: { id: 'A', name: 'a0' },
            desiredA: { id: 'A', name: 'a0' },
        },
    ])('keeps a peer-deleted row whose $side carries an extra undefined field', (peerDeletionCase) => {
        expect(reconcileOverPeerDeletion(peerDeletionCase)).toStrictEqual(['B']);
    });

    it.each([
        { edit: 'a changed scalar', baseA: { id: 'A', name: 'a0' }, desiredA: { id: 'A', name: 'a1' } },
        { edit: 'an extra defined field', baseA: { id: 'A' }, desiredA: { id: 'A', name: 'a0' } },
        { edit: 'a removed field', baseA: { id: 'A', name: 'a0' }, desiredA: { id: 'A' } },
        { edit: 'null where the base had no field', baseA: { id: 'A' }, desiredA: { id: 'A', name: null } },
        {
            edit: 'an array replaced by a record',
            baseA: { id: 'A', marks: [1] },
            desiredA: { id: 'A', marks: { 0: 1 } },
        },
        { edit: 'a longer array', baseA: { id: 'A', marks: [1] }, desiredA: { id: 'A', marks: [1, 2] } },
        {
            edit: 'a Date at another time',
            baseA: { id: 'A', edited: editedOn },
            storedA: { id: 'A', edited: editedOn.toISOString() },
            desiredA: { id: 'A', edited: new Date(Date.UTC(2026, 0, 3)) },
        },
        {
            edit: 'a value in an array hole',
            baseA: { id: 'A', marks: holeThenOne() },
            storedA: { id: 'A', marks: [null, 1] },
            desiredA: { id: 'A', marks: [2, 1] },
        },
    ])('re-inserts a peer-deleted row the writer edited with $edit', ({ baseA, storedA, desiredA }) => {
        expect(reconcileOverPeerDeletion({ baseA, storedA: storedA ?? baseA, desiredA })).toStrictEqual(['A', 'B']);
    });
});

describe('reconcileCrdtSlot captured presence under ambiguous collections (#6883)', () => {
    it('keeps a peer-deleted uniquely held row deleted when an unrelated row is duplicated in captured presence', () => {
        const row: Row = { id: 'a', name: 'a0' };
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [row] },
            value: { rows: [row] },
            documentPresence: {
                slot: {
                    rows: [row, { id: 'b', name: 'b0' }, { id: 'b', name: 'b1' }],
                },
            },
        });

        expect(slotOf(doc).rows).toStrictEqual([]);
    });

    it.each([
        { label: 'an empty captured snapshot', capturedRows: [] },
        {
            label: 'an unrelated duplicate only',
            capturedRows: [
                { id: 'b', name: 'b0' },
                { id: 'b', name: 'b1' },
            ],
        },
    ])('lands a genuinely absent seed row under $label', ({ capturedRows }) => {
        const row: Row = { id: 'a', name: 'a0' };
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [row] },
            value: { rows: [row] },
            documentPresence: { slot: { rows: capturedRows } },
        });

        expect(slotOf(doc).rows).toStrictEqual([row]);
    });

    it('keeps a peer-deleted row deleted when no document presence snapshot was captured', () => {
        const row: Row = { id: 'a', name: 'a0' };
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [row] },
            value: { rows: [row] },
            documentPresence: undefined,
        });

        expect(slotOf(doc).rows).toStrictEqual([]);
    });

    it.each([
        { label: 'an id-less record', badElement: { name: 'no-id' } },
        { label: 'a null element', badElement: null },
    ])('retains captured presence and uncertainty when the snapshot contains $label', ({ badElement }) => {
        const row: Row = { id: 'a', name: 'a0' };
        const seed: Row = { id: 'seed', name: 's0' };
        const docWithDeletedA: Doc = { slot: { rows: [] } };
        const docWithAbsentSeed: Doc = { slot: { rows: [] } };
        const capturedPresence: CrdtSlotPresence = { slot: { rows: [row, badElement] } };

        reconcileCrdtSlot({
            doc: docWithDeletedA,
            key: 'slot',
            baseValue: { rows: [row] },
            value: { rows: [row] },
            documentPresence: capturedPresence,
        });
        reconcileCrdtSlot({
            doc: docWithAbsentSeed,
            key: 'slot',
            baseValue: { rows: [seed] },
            value: { rows: [seed] },
            documentPresence: capturedPresence,
        });

        expect(slotOf(docWithDeletedA).rows).toStrictEqual([]);
        expect(slotOf(docWithAbsentSeed).rows).toStrictEqual([]);
    });

    it('retains uncertainty when the captured collection is neither an array nor undefined', () => {
        const row: Row = { id: 'a', name: 'a0' };
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [row] },
            value: { rows: [row] },
            documentPresence: { slot: { rows: { legacy: true } } },
        });

        expect(slotOf(doc).rows).toStrictEqual([]);
    });

    it('keeps a duplicated row deleted when the peer deleted it', () => {
        const doc: Doc = { slot: { rows: [] } };

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: [{ id: 'b', name: 'b0' }] },
            value: { rows: [{ id: 'b', name: 'b0' }] },
            documentPresence: {
                slot: {
                    rows: [
                        { id: 'a', name: 'a0' },
                        { id: 'b', name: 'b0' },
                        { id: 'b', name: 'b1' },
                    ],
                },
            },
        });

        expect(slotOf(doc).rows).toStrictEqual([]);
    });

    it('keeps nested peer-deleted fields deleted while still landing an absent nested seed in a uniquely held row', () => {
        type MetaRow = { id: string; name: string; meta?: string; seed?: string };
        const doc: Doc = {
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                ],
            },
        };
        const baseRows: MetaRow[] = [
            { id: 'a', name: 'a0', meta: 'mA', seed: 'sA' },
            { id: 'b', name: 'b0', meta: 'mB' },
        ];

        reconcileCrdtSlot({
            doc,
            key: 'slot',
            baseValue: { rows: baseRows },
            value: { rows: baseRows },
            documentPresence: {
                slot: {
                    rows: [
                        { id: 'a', name: 'a0', meta: 'mA' },
                        { id: 'b', name: 'b0', meta: 'mB0' },
                        { id: 'b', name: 'b1', meta: 'mB1' },
                    ],
                },
            },
        });

        expect((doc.slot as { rows: MetaRow[] }).rows).toStrictEqual([
            { id: 'a', name: 'a0', seed: 'sA' },
            { id: 'b', name: 'b0' },
        ]);
    });

    it('preserves peer edits, peer order, and surviving Automerge row identities without resurrecting deleted row a', () => {
        const initial = from<AutomergeSlotDoc>({
            slot: {
                rows: [
                    { id: 'a', name: 'a0' },
                    { id: 'b', name: 'b0' },
                    { id: 'b', name: 'b1' },
                    { id: 'c', name: 'c0' },
                ],
            },
        });
        const capturedPresence: CrdtSlotPresence = { slot: structuredClone(initial.slot) };
        const baseRows: Row[] = [
            { id: 'a', name: 'a0' },
            { id: 'b', name: 'b0' },
            { id: 'c', name: 'c0' },
        ];
        const peerDoc = change(initial, (draft) => {
            draft.slot.rows.splice(0, 1); // delete a
            draft.slot.rows.splice(1, 1); // drop duplicate b1
            draft.slot.rows[0]!.name = 'b-peer';
            const movedB: Row = { id: draft.slot.rows[0]!.id, name: draft.slot.rows[0]!.name };
            draft.slot.rows.splice(0, 1);
            draft.slot.rows.push(movedB); // reorder [c, b]
        });
        const cObjectId = getObjectId(peerDoc.slot.rows[0]);
        const bObjectId = getObjectId(peerDoc.slot.rows[1]);

        const result = change(peerDoc, (draft) => {
            reconcileCrdtSlot({
                doc: draft,
                key: 'slot',
                baseValue: { rows: baseRows },
                value: {
                    rows: [
                        { id: 'a', name: 'a0' },
                        { id: 'b', name: 'b0' },
                        { id: 'c', name: 'c0' },
                    ],
                },
                documentPresence: capturedPresence,
            });
        });

        expect(plainRows(result)).toStrictEqual([
            { id: 'c', name: 'c0' },
            { id: 'b', name: 'b-peer' },
        ]);
        expect(getObjectId(result.slot.rows[0])).toBe(cObjectId);
        expect(getObjectId(result.slot.rows[1])).toBe(bObjectId);
    });
});
