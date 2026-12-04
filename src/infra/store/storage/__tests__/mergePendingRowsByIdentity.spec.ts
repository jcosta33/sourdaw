import { describe, expect, it } from 'vitest';

import { mergePendingRowsByIdentity } from '../mergePendingRowsByIdentity';

function sameRow(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

function merge(baseRows: unknown, pendingRows: unknown, authorityRows: unknown) {
    return mergePendingRowsByIdentity({ baseRows, pendingRows, authorityRows, sameRow });
}

const rowA = { id: 'a', name: 'a' };
const rowB = { id: 'b', name: 'b' };
const wellFormed = [rowA, rowB];

describe('mergePendingRowsByIdentity', () => {
    it('merges well-formed lists, so the null cases below are not a default', () => {
        const edited = { id: 'a', name: 'edited' };
        expect(merge(wellFormed, [edited, rowB], wellFormed)).toEqual([edited, rowB]);
    });

    it.each([
        { side: 'base', base: [rowA, rowA], pending: wellFormed, authority: wellFormed },
        { side: 'pending', base: wellFormed, pending: [rowA, rowA], authority: wellFormed },
        { side: 'authority', base: wellFormed, pending: wellFormed, authority: [rowA, rowA] },
    ])('returns null when the $side list holds a duplicate id', ({ base, pending, authority }) => {
        expect(merge(base, pending, authority)).toBeNull();
    });

    it.each([
        { shape: 'a row without an id', rows: [{ name: 'no id' }] },
        { shape: 'a row with a non-string id', rows: [{ id: 7 }] },
    ])('returns null when a list holds $shape', ({ rows }) => {
        expect(merge(wellFormed, wellFormed, rows)).toBeNull();
        expect(merge(wellFormed, rows, wellFormed)).toBeNull();
        expect(merge(rows, wellFormed, wellFormed)).toBeNull();
    });

    it.each([
        { shape: 'a list of scalars', rows: ['x'] },
        { shape: 'a list holding an array', rows: [[rowA]] },
        { shape: 'a list holding null', rows: [null] },
        { shape: 'a value that is not a list', rows: { id: 'a' } },
    ])('returns null when a list is $shape', ({ rows }) => {
        expect(merge(wellFormed, wellFormed, rows)).toBeNull();
        expect(merge(wellFormed, rows, wellFormed)).toBeNull();
        expect(merge(rows, wellFormed, wellFormed)).toBeNull();
    });

    it('keeps the peer row, renamed, when the write removed it', () => {
        const rowC = { id: 'c', name: 'c' };
        const renamed = { id: 'a', name: 'renamed by peer' };

        expect(merge([rowA, rowB, rowC], [rowB, rowC], [renamed, rowB, rowC])).toEqual([renamed, rowB, rowC]);
    });

    it('places a write-only row after its predecessor when the peer inserted a row before it', () => {
        const rowC = { id: 'c', name: 'c' };
        const local = { id: 'local', name: 'local' };
        const peerFront = { id: 'x', name: 'x' };

        expect(merge([rowA, rowB, rowC], [rowA, local, rowB, rowC], [peerFront, rowA, rowB, rowC])).toEqual([
            peerFront,
            rowA,
            local,
            rowB,
            rowC,
        ]);
    });

    it('places a write-only row after the nearest surviving predecessor when the peer deleted its neighbour', () => {
        const rowC = { id: 'c', name: 'c' };
        const local = { id: 'local', name: 'local' };

        expect(merge([rowA, rowB, rowC], [rowA, rowB, local, rowC], [rowA, rowC])).toEqual([rowA, local, rowC]);
    });

    it('keeps only the peer row when the write and a peer both add the same id', () => {
        const pendingNew = { id: 'new', name: 'local' };
        const peerNew = { id: 'new', name: 'peer' };

        expect(merge(wellFormed, [...wellFormed, pendingNew], [...wellFormed, peerNew])).toEqual([rowA, rowB, peerNew]);
    });
});
