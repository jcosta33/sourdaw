import { change, clone, from, getHeads, merge } from '@automerge/automerge';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { automergeRepository } from '#/modules/CrdtDocument/repositories/automergeRepository';
import { registerCrdtStorageRuntime } from '#/modules/CrdtDocument/useCases/registerCrdtStorageRuntime';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores/midiStore';
import { setNoteVelocity } from '#/modules/MIDI/useCases';

import { flushAutomergeStorageWrites } from '../createAutomergeStorage';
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
        expect(getHeads(result).length).toBeGreaterThan(0);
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
});
