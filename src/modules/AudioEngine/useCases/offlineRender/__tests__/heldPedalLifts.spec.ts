import { describe, expect, it } from 'vitest';

import { listHeldPedalLifts, type PedalMove } from '../heldPedalLifts';

const LATER_LIFT: PedalMove = { time: 3, controller: 64, value: 0 };

describe('listHeldPedalLifts', () => {
    it('lifts a pedal whose last move before the end set it down, when the arrangement lifts it later', () => {
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 127 }], 2, [LATER_LIFT])).toEqual([
            { controller: 64, channel: 0 },
        ]);
    });

    it('owes nothing for a pedal the arrangement never moves again, as a held pedal stays down on main', () => {
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 127 }], 2, [])).toEqual([]);
    });

    it('lifts only for a later release: a later press alone leaves the pedal down', () => {
        const down: PedalMove = { time: 1, controller: 64, value: 127 };
        const laterPress: PedalMove = { time: 3, controller: 64, value: 127 };

        expect(listHeldPedalLifts([down], 2, [laterPress])).toEqual([]);
        expect(listHeldPedalLifts([down], 2, [{ ...laterPress, value: 40 }])).toEqual([]);
        expect(listHeldPedalLifts([{ ...down, controller: 66 }], 2, [{ ...laterPress, controller: 66 }])).toEqual([]);
    });

    it('lifts for a later press that is followed by a later release', () => {
        const down: PedalMove = { time: 1, controller: 64, value: 127 };

        expect(
            listHeldPedalLifts([down], 2, [
                { ...down, time: 3 },
                { ...LATER_LIFT, time: 4 },
            ])
        ).toEqual([{ controller: 64, channel: 0 }]);
    });

    it('counts only a later move of that same pedal on that same channel', () => {
        const down: PedalMove = { time: 1, controller: 64, value: 127, channel: 2 };

        expect(listHeldPedalLifts([down], 2, [{ ...LATER_LIFT, controller: 66, channel: 2 }])).toEqual([]);
        expect(listHeldPedalLifts([down], 2, [{ ...LATER_LIFT, channel: 3 }])).toEqual([]);
        expect(listHeldPedalLifts([down], 2, [{ ...LATER_LIFT, channel: 2 }])).toEqual([
            { controller: 64, channel: 2 },
        ]);
    });

    it('reads sustain as down above zero, since only zero lifts it', () => {
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 1 }], 2, [LATER_LIFT])).toHaveLength(1);
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 40 }], 2, [LATER_LIFT])).toHaveLength(1);
        expect(listHeldPedalLifts([{ time: 1, controller: 64, value: 0 }], 2, [LATER_LIFT])).toEqual([]);
    });

    it('reads sostenuto and soft as switches: down from 64, up below it', () => {
        const later = (controller: number): PedalMove => ({ ...LATER_LIFT, controller });

        expect(listHeldPedalLifts([{ time: 1, controller: 66, value: 63 }], 2, [later(66)])).toEqual([]);
        expect(listHeldPedalLifts([{ time: 1, controller: 66, value: 64 }], 2, [later(66)])).toHaveLength(1);
        expect(listHeldPedalLifts([{ time: 1, controller: 67, value: 63 }], 2, [later(67)])).toEqual([]);
        expect(listHeldPedalLifts([{ time: 1, controller: 67, value: 64 }], 2, [later(67)])).toHaveLength(1);
    });

    it('owes nothing for a pedal already up, or one a move after the end would press', () => {
        expect(
            listHeldPedalLifts(
                [
                    { time: 1, controller: 64, value: 127 },
                    { time: 1.5, controller: 64, value: 0 },
                    { time: 2, controller: 66, value: 127 },
                ],
                2,
                [LATER_LIFT, { ...LATER_LIFT, controller: 66 }]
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
                2,
                [LATER_LIFT, { ...LATER_LIFT, controller: 67, channel: 3 }]
            )
        ).toEqual([
            { controller: 64, channel: 0 },
            { controller: 67, channel: 3 },
        ]);
    });

    it('ignores controllers that are not pedals', () => {
        expect(
            listHeldPedalLifts([{ time: 1, controller: 1, value: 127 }], 2, [{ ...LATER_LIFT, controller: 1 }])
        ).toEqual([]);
    });
});
