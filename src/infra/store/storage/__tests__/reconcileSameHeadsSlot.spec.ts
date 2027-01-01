import { change, clone, from, getConflicts, merge } from '@automerge/automerge';
import { describe, expect, it } from 'vitest';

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
