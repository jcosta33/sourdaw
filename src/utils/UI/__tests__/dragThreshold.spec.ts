import { describe, expect, it } from 'vitest';

import { createDragTracker } from '../dragThreshold';

describe('createDragTracker', () => {
    it.each([1, -1])('starts no drag until the pointer is 3px from the press, going %i', (direction) => {
        const track = createDragTracker(100);

        expect(track(100 + 2 * direction)).toBeNull();
        expect(track(100 + 3 * direction)).toBe(3 * direction);
    });

    it('follows by the full distance once started, back inside the threshold too', () => {
        const track = createDragTracker(100);
        track(140);

        expect(track(101)).toBe(1);
        expect(track(99)).toBe(-1);
    });

    it('gives the item its own values back on the point of the press', () => {
        const track = createDragTracker(100);
        track(140);

        expect(track(100)).toBeNull();
    });
});
