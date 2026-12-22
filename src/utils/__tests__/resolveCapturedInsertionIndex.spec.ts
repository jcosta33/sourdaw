import { describe, expect, it } from 'vitest';

import { resolveCapturedInsertionIndex } from '../resolveCapturedInsertionIndex';

const CAPTURED = ['b', 'a', 'c'];

describe('resolveCapturedInsertionIndex', () => {
    it('inserts right after the nearest preceding captured key that is present', () => {
        expect(resolveCapturedInsertionIndex(['p', 'q', 'b', 'c'], 'a', CAPTURED)).toBe(3);
    });

    it('prefers the preceding neighbour when the two neighbours have been moved apart', () => {
        expect(resolveCapturedInsertionIndex(['c', 'p', 'b'], 'a', CAPTURED)).toBe(3);
    });

    it('inserts right before the nearest following captured key when no preceding one is present', () => {
        expect(resolveCapturedInsertionIndex(['p', 'q', 'c'], 'a', CAPTURED)).toBe(2);
    });

    it('falls back to the captured index when no captured neighbour is present', () => {
        expect(resolveCapturedInsertionIndex(['p', 'q', 'r'], 'a', CAPTURED)).toBe(1);
    });

    it('clamps the captured index to the end of a shorter list', () => {
        expect(resolveCapturedInsertionIndex([], 'c', CAPTURED)).toBe(0);
    });

    it('appends when no order was captured', () => {
        expect(resolveCapturedInsertionIndex(['b', 'c'], 'a', undefined)).toBe(2);
    });

    it('appends a key the captured order does not name', () => {
        expect(resolveCapturedInsertionIndex(['b', 'c'], 'z', CAPTURED)).toBe(2);
    });

    it('rebuilds the captured order when keys are placed one after another', () => {
        const keys = ['b1', 'c1'];
        const captured = ['b1', 'a1', 'a2', 'c1', 'a3'];

        for (const key of ['a1', 'a2', 'a3']) {
            keys.splice(resolveCapturedInsertionIndex(keys, key, captured), 0, key);
        }

        expect(keys).toEqual(captured);
    });
});
