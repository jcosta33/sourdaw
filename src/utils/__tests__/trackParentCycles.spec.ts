import { describe, expect, it } from 'vitest';

import { breakTrackParentCycles } from '../TrackParentCycles';

type Row = { id: string; parentId: string | null };

const row = (id: string, parentId: string | null): Row => ({ id, parentId });

const parentsOf = (rows: readonly Row[]) => rows.map((track) => [track.id, track.parentId]);

describe('breakTrackParentCycles', () => {
    it('clears the link that closes a two-track cycle, found walking from the first track', () => {
        const result = breakTrackParentCycles([row('a', 'b'), row('b', 'a')]);

        expect(parentsOf(result)).toEqual([
            ['a', 'b'],
            ['b', null],
        ]);
    });

    it('clears one link of a three-track cycle, the one that closes it from the first track', () => {
        const result = breakTrackParentCycles([row('a', 'b'), row('b', 'c'), row('c', 'a')]);

        expect(parentsOf(result)).toEqual([
            ['a', 'b'],
            ['b', 'c'],
            ['c', null],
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
        const result = breakTrackParentCycles([row('tail', 'a'), row('a', 'b'), row('b', 'a')]);

        expect(parentsOf(result)).toEqual([
            ['tail', 'a'],
            ['a', 'b'],
            ['b', null],
        ]);
    });

    it('breaks every disjoint cycle', () => {
        const result = breakTrackParentCycles([
            row('a', 'b'),
            row('b', 'a'),
            row('c', 'd'),
            row('d', 'c'),
            row('e', 'e'),
        ]);

        expect(parentsOf(result)).toEqual([
            ['a', 'b'],
            ['b', null],
            ['c', 'd'],
            ['d', null],
            ['e', null],
        ]);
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
