import { describe, expect, it } from 'vitest';

import { breakTrackParentCycles } from '../trackParentCycles';

type Row = { id: string; parentId: string | null };

const row = (id: string, parentId: string | null): Row => ({ id, parentId });

const parentsOf = (rows: readonly Row[]) => rows.map((track) => [track.id, track.parentId]);

describe('breakTrackParentCycles', () => {
    it('clears the link of the smallest id in a two-track cycle', () => {
        const result = breakTrackParentCycles([row('a', 'b'), row('b', 'a')]);

        expect(parentsOf(result)).toEqual([
            ['a', null],
            ['b', 'a'],
        ]);
    });

    it('clears the link of the smallest id in a three-track cycle', () => {
        const result = breakTrackParentCycles([row('b', 'c'), row('c', 'a'), row('a', 'b')]);

        expect(parentsOf(result)).toEqual([
            ['b', 'c'],
            ['c', 'a'],
            ['a', null],
        ]);
    });

    it('clears a self-parent', () => {
        const result = breakTrackParentCycles([row('a', 'a'), row('b', null)]);

        expect(parentsOf(result)).toEqual([
            ['a', null],
            ['b', null],
        ]);
    });

    it('keeps a tail that hangs off a cycle attached to it', () => {
        const result = breakTrackParentCycles([row('tail', 'b'), row('a', 'b'), row('b', 'a')]);

        expect(parentsOf(result)).toEqual([
            ['tail', 'b'],
            ['a', null],
            ['b', 'a'],
        ]);
    });

    it('breaks every disjoint cycle', () => {
        const result = breakTrackParentCycles([
            row('b', 'a'),
            row('a', 'b'),
            row('d', 'c'),
            row('c', 'd'),
            row('e', 'e'),
        ]);

        expect(parentsOf(result)).toEqual([
            ['b', 'a'],
            ['a', null],
            ['d', 'c'],
            ['c', null],
            ['e', null],
        ]);
    });

    it.each([
        ['two tracks', [row('a', 'b'), row('b', 'a')]],
        ['three tracks', [row('a', 'b'), row('b', 'c'), row('c', 'a')]],
        ['a cycle with a tail', [row('tail', 'c'), row('a', 'b'), row('b', 'c'), row('c', 'a')]],
    ])('repairs %s to the same hierarchy whatever the row order', (_name, tracks) => {
        const parentById = (rows: readonly Row[]) => new Map(rows.map((track) => [track.id, track.parentId]));

        const forward = parentById(breakTrackParentCycles([...tracks]));
        const reversed = parentById(breakTrackParentCycles([...tracks].reverse()));

        expect(reversed).toEqual(forward);
    });

    it('returns an acyclic forest as the same array with the same rows', () => {
        const tracks = [row('root', null), row('child', 'root'), row('grandchild', 'child'), row('orphan', 'missing')];

        const result = breakTrackParentCycles(tracks);

        expect(result).toBe(tracks);
    });

    it('keeps the identity of tracks outside the cycle and leaves links to missing tracks alone', () => {
        const outside = row('outside', 'missing');
        const result = breakTrackParentCycles([outside, row('a', 'b'), row('b', 'a')]);

        expect(result[0]).toBe(outside);
        expect(result[0]?.parentId).toBe('missing');
    });

    it('leaves no cycle behind when walked from every track', () => {
        const result = breakTrackParentCycles([row('a', 'b'), row('b', 'c'), row('c', 'b'), row('d', 'a')]);
        const byId = new Map(result.map((track) => [track.id, track]));

        for (const start of result) {
            const seen = new Set<string>();
            let current: Row | undefined = start;
            while (current) {
                expect(seen.has(current.id)).toBe(false);
                seen.add(current.id);
                current = current.parentId === null ? undefined : byId.get(current.parentId);
            }
        }
    });
});
