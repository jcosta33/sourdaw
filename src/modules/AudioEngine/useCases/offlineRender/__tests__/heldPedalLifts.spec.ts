import { describe, expect, it } from 'vitest';

import { listHeldPedalLifts } from '../heldPedalLifts';

describe('listHeldPedalLifts', () => {
    it('lifts a pedal whose last move before the end set it down', () => {
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 127 }], 2)).toEqual([
            { controller: 64, channel: 0 },
        ]);
    });

    it('reads a switch as down from 64 and as up below it', () => {
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 63 }], 2)).toEqual([]);
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 64 }], 2)).toHaveLength(1);
    });

    it('owes nothing for a pedal already up, or one a move after the end would press', () => {
        expect(
            listHeldPedalLifts(
                [
                    { time: 1, controller: 64, value: 127 },
                    { time: 1.5, controller: 64, value: 0 },
                    { time: 2, controller: 66, value: 127 },
                ],
                2
            )
        ).toEqual([]);
    });

    it('lets the later of two moves at one time hold, and each channel keep its own pedal', () => {
        expect(
            listHeldPedalLifts(
                [
                    { time: 1, controller: 64, value: 0 },
                    { time: 1, controller: 64, value: 127 },
                    { time: 1, controller: 67, value: 127, channel: 3 },
                ],
                2
            )
        ).toEqual([
            { controller: 64, channel: 0 },
            { controller: 67, channel: 3 },
        ]);
    });

    it('ignores controllers that are not pedals', () => {
        expect(listHeldPedalLifts([{ time: 1, controller: 1, value: 127 }], 2)).toEqual([]);
    });
});
