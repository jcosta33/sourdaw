import { describe, expect, it } from 'vitest';

import { findControlRise, findNoticeLift, liftedNoticeStyle } from '../noticeLift';

/** At rest this card spans 692 to 1012 across and 670 to 730 down a window 768 high. */
const card = { left: 692, right: 1012, height: 60 };

const foot = { left: 152, right: 872, top: 640, bottom: 692 };

describe('findNoticeLift', () => {
    it('stands the card 8px above a foot it would cover', () => {
        expect(findNoticeLift({ card, foot, viewportHeight: 768 })).toBe(136);
    });

    it.each([
        { place: 'beside the foot', covered: { ...foot, right: 692 } },
        { place: 'below a foot that ends above it', covered: { ...foot, top: 618, bottom: 670 } },
        { place: 'above a foot that starts below it', covered: { ...foot, top: 730, bottom: 768 } },
    ])('leaves a card at rest $place where it is', ({ covered }) => {
        expect(findNoticeLift({ card, foot: covered, viewportHeight: 768 })).toBeUndefined();
    });

    it('lifts a taller card off a foot that a shorter one leaves clear', () => {
        const higher = { ...foot, top: 600, bottom: 660 };

        expect(findNoticeLift({ card, foot: higher, viewportHeight: 768 })).toBeUndefined();
        expect(findNoticeLift({ card: { ...card, height: 100 }, foot: higher, viewportHeight: 768 })).toBe(176);
    });

    it('follows the same rule in a window 360 wide', () => {
        const lift = findNoticeLift({
            card: { left: 28, right: 348, height: 60 },
            foot: { left: 16, right: 344, top: 560, bottom: 612 },
            viewportHeight: 640,
        });

        expect(lift).toBe(88);
    });

    it('keeps a lifted card inside the window', () => {
        expect(liftedNoticeStyle(136)).toEqual({ bottom: 136, maxHeight: 'calc(100dvh - 148px)' });
    });
});

describe('findControlRise', () => {
    const control = { left: 700, right: 860, top: 580, bottom: 610 };

    it('measures the rise that ends a covered control 8px above a lifted card', () => {
        expect(findControlRise({ card, foot: control, viewportHeight: 768 }, 136)).toBe(46);
    });

    it('asks no rise of a control the card leaves in sight', () => {
        const beside = { ...control, left: 152, right: 600 };

        expect(findControlRise({ card, foot: beside, viewportHeight: 768 }, 136)).toBe(0);
    });
});
