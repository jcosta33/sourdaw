import { change, clone, from, getConflicts, merge } from '@automerge/automerge';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { automergeRepository } from '#/modules/CrdtDocument/repositories/automergeRepository';
import { registerCrdtStorageRuntime } from '#/modules/CrdtDocument/useCases/registerCrdtStorageRuntime';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores/midiStore';
import { setNoteVelocity } from '#/modules/MIDI/useCases';

import { createAutomergeStorage, flushAutomergeStorageWrites } from '../createAutomergeStorage';
import { reconcileSameHeadsSlot } from '../reconcileSameHeadsSlot';

type SlotDoc = { slot: Record<string, unknown> };

describe('reconcileSameHeadsSlot', () => {
    it('skips unchanged subtrees without reading them from the live draft and applies a single nested edit', () => {
        const untouchedClip = [{ id: 'u1', velocity: 90 }];
        const editedClipBefore = [
            { id: 'n1', velocity: 80 },
            { id: 'n2', velocity: 70 },
        ];
        const baseValue = {
            notesByClipId: { untouched: untouchedClip, edited: editedClipBefore },
            keep: true,
        };
        const desiredValue = {
            notesByClipId: {
                untouched: untouchedClip,
                edited: [editedClipBefore[0]!, { ...editedClipBefore[1]!, velocity: 42 }],
            },
            keep: true,
        };

        let untouchedReads = 0;
        const liveNotesMap = new Proxy<Record<string, unknown>>(
            {
                untouched: [{ id: 'u1', velocity: 90 }],
                edited: [
                    { id: 'n1', velocity: 80 },
                    { id: 'n2', velocity: 70 },
                ],
            },
            {
                get(target, prop, receiver) {
                    if (prop === 'untouched') {
                        untouchedReads += 1;
                    }
                    return Reflect.get(target, prop, receiver);
                },
            }
        );
        const doc: SlotDoc = { slot: { notesByClipId: liveNotesMap, keep: true } };

        const result = reconcileSameHeadsSlot({ doc, key: 'slot', baseValue, value: desiredValue });

        expect(result).toStrictEqual({ applied: true, valueMatchesDesired: true });
        expect(untouchedReads).toBe(0);
        expect(doc.slot).toEqual(desiredValue);
    });

    it('adds and deletes own keys cleanly on a plain object', () => {
        const doc: SlotDoc = { slot: { a: 1, removed: 2 } };
        const result = reconcileSameHeadsSlot({
            doc,
            key: 'slot',
            baseValue: { a: 1, removed: 2 },
            value: { a: 1, added: 3 },
        });
        expect(result).toStrictEqual({ applied: true, valueMatchesDesired: true });
        expect(doc.slot).toStrictEqual({ a: 1, added: 3 });
    });

    it.each([
        {
            label: 'array length mismatch',
            base: { items: [1, 2] },
            desired: { items: [1, 2, 3] },
        },
        {
            label: 'omitted undefined leaf',
            base: { a: 1 },
            desired: { a: 1, opt: undefined },
        },
        {
            label: 'signed negative zero leaf',
            base: { a: 0 },
            desired: { a: -0 },
        },
        {
            label: 'NaN leaf',
            base: { a: 1 },
            desired: { a: Number.NaN },
        },
        {
            label: 'non-plain object',
            base: { a: 1 },
            desired: { a: new Date(0) },
        },
        {
            label: 'getter property',
            base: { a: 1 },
            desired: (() => {
                const obj: Record<string, unknown> = {};
                Object.defineProperty(obj, 'a', { enumerable: true, get: () => 2 });
                return obj;
            })(),
        },
        {
            label: 'symbol key',
            base: { a: 1 },
            desired: { a: 2, [Symbol('extra')]: true },
        },
        {
            label: 'non-enumerable property',
            base: { a: 1 },
            desired: (() => {
                const obj: Record<string, unknown> = { a: 2 };
                Object.defineProperty(obj, 'hidden', { enumerable: false, value: 1 });
                return obj;
            })(),
        },
    ])('bails out without mutating doc on $label', ({ base, desired }) => {
        const doc: SlotDoc = { slot: structuredClone(base) };
        const before = structuredClone(doc.slot);
        const result = reconcileSameHeadsSlot({ doc, key: 'slot', baseValue: base, value: desired });
        expect(result).toStrictEqual({ applied: false });
        expect(doc.slot).toStrictEqual(before);
    });

    it('bails out when the live slot holds an Automerge conflict', () => {
        const initial = from<SlotDoc>({ slot: { a: 1 } });
        const branchBCopy = clone(initial);
        const branchA = change(initial, (draft) => {
            draft.slot = { a: 2 };
        });
        const branchB = change(branchBCopy, (draft) => {
            draft.slot = { a: 3 };
        });
        const merged = merge(branchA, branchB);

        const result = change(merged, (draft) => {
            const outcome = reconcileSameHeadsSlot({
                doc: draft,
                key: 'slot',
                baseValue: { a: 2 },
                value: { a: 4 },
            });
            expect(outcome).toStrictEqual({ applied: false });
        });
        const conflicts = getConflicts(result, 'slot');
        expect(conflicts).toBeDefined();
        expect(
            Object.values(conflicts ?? {})
                .map((entry) => (entry as { a: number }).a)
                .toSorted()
        ).toStrictEqual([2, 3]);
    });

    it('bails out atomically without partial mutation when a later sibling fails validation', () => {
        const doc: SlotDoc = { slot: { ok: 1, nested: { bad: 2 } } };
        const result = reconcileSameHeadsSlot({
            doc,
            key: 'slot',
            baseValue: { ok: 1, nested: { bad: 2 } },
            value: { ok: 99, nested: { bad: -0 } },
        });
        expect(result).toStrictEqual({ applied: false });
        expect(doc.slot).toStrictEqual({ ok: 1, nested: { bad: 2 } });
    });

    it('bails out on __proto__ own keys and circular standalone inputs', () => {
        const protoDesired: Record<string, unknown> = {};
        Object.defineProperty(protoDesired, '__proto__', {
            value: { polluted: 1 },
            enumerable: true,
            configurable: true,
            writable: true,
        });
        const protoDoc: SlotDoc = { slot: { a: 1 } };
        expect(
            reconcileSameHeadsSlot({ doc: protoDoc, key: 'slot', baseValue: { a: 1 }, value: protoDesired })
        ).toStrictEqual({ applied: false });
        expect(Object.prototype).not.toHaveProperty('polluted');

        const circularBase: Record<string, unknown> = { a: 1 };
        circularBase.self = circularBase;
        const circularDesired: Record<string, unknown> = { a: 2 };
        circularDesired.self = circularDesired;
        const circularDoc: SlotDoc = { slot: { a: 1 } };
        expect(
            reconcileSameHeadsSlot({ doc: circularDoc, key: 'slot', baseValue: circularBase, value: circularDesired })
        ).toStrictEqual({ applied: false });
    });

    it('preserves exact IEEE-754 Float64 leaves on a live Automerge doc', () => {
        const nextDown1 = 1 - Number.EPSILON / 2;
        const sum = 0.1 + 0.2;
        const initial = from<SlotDoc>({ slot: { x: 0, y: 0 } });
        const result = change(initial, (draft) => {
            const outcome = reconcileSameHeadsSlot({
                doc: draft,
                key: 'slot',
                baseValue: { x: 0, y: 0 },
                value: { x: nextDown1, y: sum },
            });
            expect(outcome).toStrictEqual({ applied: true, valueMatchesDesired: true });
        });
        expect(Object.is((result.slot as { x: number }).x, nextDown1)).toBe(true);
        expect(Object.is((result.slot as { y: number }).y, sum)).toBe(true);
    });
});

describe('createAutomergeStorage same-heads integration with midiStore', () => {
    beforeAll(() => {
        registerProjectSlotProjections();
        registerCrdtStorageRuntime();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        flushAutomergeStorageWrites();
    });

    it('emits only one midiStore notification wave per velocity edit when heads are unchanged', () => {
        automergeRepository.createProject('same-heads-midi');
        flushAutomergeStorageWrites();
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                c1: [
                    { id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 },
                    { id: 'n2', pitch: 62, startBeat: 1, duration: 0.5, velocity: 90 },
                ],
                c2: [{ id: 'n3', pitch: 64, startBeat: 0, duration: 0.5, velocity: 80 }],
            },
        });
        flushAutomergeStorageWrites();

        let notifications = 0;
        const unsubscribe = midiStore.subscribe(() => {
            notifications += 1;
        });
        try {
            setNoteVelocity('c1', 'n1', 55);
            flushAutomergeStorageWrites();

            expect(notifications).toBe(1);
            expect(midiStore.value?.notesByClipId.c1?.[0]?.velocity).toBe(55);
            const docMidi = automergeRepository.getDoc<{ midi: { notesByClipId: { c1: { velocity: number }[] } } }>(
                'root'
            )?.midi;
            expect(docMidi?.notesByClipId.c1[0]?.velocity).toBe(55);
        } finally {
            unsubscribe();
        }
    });

    it('falls back to full reconcile when document heads move before flush and preserves peer edits (#4858)', () => {
        automergeRepository.createProject('moved-heads-midi');
        flushAutomergeStorageWrites();
        midiStore.set({
            ...defaultMidiStoreState,
            notesByClipId: {
                c1: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 100 }],
                c2: [{ id: 'n2', pitch: 64, startBeat: 0, duration: 0.5, velocity: 80 }],
            },
        });
        flushAutomergeStorageWrites();

        setNoteVelocity('c1', 'n1', 50);
        // Simulate a concurrent document change moving heads before the rAF flush lands.
        automergeRepository.changeDoc<{ midi: { notesByClipId: { c2: { velocity: number }[] } } }>('root', (doc) => {
            doc.midi.notesByClipId.c2[0]!.velocity = 123;
        });
        flushAutomergeStorageWrites();

        const docMidi = automergeRepository.getDoc<{
            midi: { notesByClipId: { c1: { velocity: number }[]; c2: { velocity: number }[] } };
        }>('root')?.midi;
        expect(docMidi?.notesByClipId.c1[0]?.velocity).toBe(50);
        expect(docMidi?.notesByClipId.c2[0]?.velocity).toBe(123);
    });

    it('clears same-heads trust on setProjected so the next commit falls back to full decode and preserves #4858 (B1)', () => {
        automergeRepository.createProject('set-projected-clears-same-heads');
        flushAutomergeStorageWrites();
        automergeRepository.changeDoc<{ projSlot?: { a: number; b: number } }>('root', (doc) => {
            doc.projSlot = { a: 999, b: 1 };
        });
        const adapter = createAutomergeStorage<{ a: number; b: number }>('root', 'projSlot');
        adapter.hydrate();

        adapter.setProjected({ a: 0, b: 1 });
        adapter.set({ a: 0, b: 2 });
        flushAutomergeStorageWrites();

        expect(automergeRepository.getDoc<{ projSlot: { a: number; b: number } }>('root')?.projSlot).toStrictEqual({
            a: 999,
            b: 2,
        });
        expect(adapter.get()).toStrictEqual({ a: 999, b: 2 });

        adapter.setProjected(null);
        adapter.set({ a: 7, b: 8 });
        flushAutomergeStorageWrites();
        expect(automergeRepository.getDoc<{ projSlot: { a: number; b: number } }>('root')?.projSlot).toStrictEqual({
            a: 7,
            b: 8,
        });
        expect(adapter.get()).toStrictEqual({ a: 7, b: 8 });
    });

    it('clears same-heads trust when registerInboundProjector rewrites committedCacheValue (B1)', () => {
        automergeRepository.createProject('projector-clears-same-heads');
        flushAutomergeStorageWrites();
        automergeRepository.changeDoc<{ guardSlot?: { a: number; b: number } }>('root', (doc) => {
            doc.guardSlot = { a: 10, b: 1 };
        });
        const adapter = createAutomergeStorage<{ a: number; b: number }>('root', 'guardSlot');
        adapter.hydrate();

        adapter.set({ a: 10, b: 2 });
        adapter.registerInboundProjector?.(({ value, purpose }) =>
            purpose === 'baseline' && value ? { ...value, a: 42 } : value
        );
        flushAutomergeStorageWrites();

        expect(automergeRepository.getDoc<{ guardSlot: { a: number; b: number } }>('root')?.guardSlot).toStrictEqual({
            a: 10,
            b: 2,
        });
    });

    it('does not mark a post-claim setProjected value as matching raw committed bytes (B2)', () => {
        automergeRepository.createProject('post-claim-set-projected');
        flushAutomergeStorageWrites();
        automergeRepository.changeDoc<{ claimSlot?: { a: number; b: number } }>('root', (doc) => {
            doc.claimSlot = { a: 1, b: 1 };
        });
        const adapter = createAutomergeStorage<{ a: number; b: number }>('root', 'claimSlot');
        adapter.hydrate();

        adapter.set({ a: 1, b: 2 });
        const unsub = automergeRepository.onChange((docId) => {
            if (docId === 'root') {
                adapter.setProjected({ a: 99, b: 2 });
            }
        });
        try {
            flushAutomergeStorageWrites();
        } finally {
            unsub();
        }

        expect(automergeRepository.getDoc<{ claimSlot: { a: number; b: number } }>('root')?.claimSlot).toStrictEqual({
            a: 1,
            b: 2,
        });
        adapter.set({ a: 99, b: 3 });
        flushAutomergeStorageWrites();
        expect(automergeRepository.getDoc<{ claimSlot: { a: number; b: number } }>('root')?.claimSlot).toStrictEqual({
            a: 99,
            b: 3,
        });
    });
});
