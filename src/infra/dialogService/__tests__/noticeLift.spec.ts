import { describe, expect, it } from 'vitest';

import {
    computeMaxDockedHeight,
    findNoticePlacement,
    isSameNoticePlacement,
    noticePlacementStyle,
} from '../noticeLift';

describe('computeMaxDockedHeight', () => {
    it('clamps between 48px minimum and 180px maximum using 25% of viewport height', () => {
        expect(computeMaxDockedHeight(160)).toBe(48);
        expect(computeMaxDockedHeight(240)).toBe(60);
        expect(computeMaxDockedHeight(640)).toBe(160);
        expect(computeMaxDockedHeight(720)).toBe(180);
        expect(computeMaxDockedHeight(900)).toBe(180);
    });
});

describe('findNoticePlacement', () => {
    it('places the card to the right when the right gutter fits 340px', () => {
        // Export Audio (860px wide) centered in 1600x900 leaves 370px right gutter.
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 370, right: 1230, top: 106, bottom: 794 },
                viewportWidth: 1600,
                viewportHeight: 900,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'side-right' });

        // ConfirmDialog (380px wide) centered in 1280x720 leaves 450px right gutter.
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 450, right: 830, top: 260, bottom: 460 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'side-right' });
    });

    it('places the card to the left when only the left gutter fits', () => {
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 400, right: 1200, top: 100, bottom: 600 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'side-left' });
    });

    it('treats 340px gutter as fitting side placement and 339px as not fitting', () => {
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 100, right: 940, top: 100, bottom: 680 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'side-right' });

        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 340, right: 941, top: 100, bottom: 680 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'side-left' });

        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 339, right: 941, top: 100, bottom: 680 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 180, topClearance: 80 });
    });

    it('leaves the card at rest when neither side fits and vertical clearance is at least 8px', () => {
        // ConfirmDialog centered in 1024x768: resting card spans 670..730, clearing bottom 460 by >= 8px.
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 200, right: 824, top: 180, bottom: 460 },
                viewportWidth: 1024,
                viewportHeight: 768,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'rest' });

        // Exact 8px gap below dialog bottom: restingTop (670) === dialog.bottom (662) + 8.
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 200, right: 824, top: 180, bottom: 662 },
                viewportWidth: 1024,
                viewportHeight: 768,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'rest' });

        // 7px gap below dialog bottom falls back to top-dock.
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 200, right: 824, top: 180, bottom: 663 },
                viewportWidth: 1024,
                viewportHeight: 768,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 180, topClearance: 80 });
    });

    it('top-docks for Export Audio at 1280x720 with non-overlapping clearance', () => {
        const placement = findNoticePlacement({
            cardHeight: 60,
            dialog: { left: 210, right: 1070, top: 16, bottom: 704 },
            viewportWidth: 1280,
            viewportHeight: 720,
            currentlyDockedTop: false,
        });

        expect(placement).toEqual({ kind: 'top-dock', maxHeight: 180, topClearance: 80 });
        if (placement.kind === 'top-dock') {
            const dockedBottom = 12 + Math.min(60, placement.maxHeight);
            expect(placement.topClearance).toBeGreaterThanOrEqual(dockedBottom + 8);
        }
    });

    it('top-docks for Preferences (920x640) at 1280x720', () => {
        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 180, right: 1100, top: 40, bottom: 680 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 180, topClearance: 80 });
    });

    it('top-docks on narrow (360x640) and tiny (320x240) viewports', () => {
        expect(
            findNoticePlacement({
                cardHeight: 64,
                dialog: { left: 16, right: 344, top: 16, bottom: 624 },
                viewportWidth: 360,
                viewportHeight: 640,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 160, topClearance: 84 });

        expect(
            findNoticePlacement({
                cardHeight: 60,
                dialog: { left: 16, right: 304, top: 16, bottom: 224 },
                viewportWidth: 320,
                viewportHeight: 240,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 60, topClearance: 80 });
    });

    it('caps oversized or enlarged-text cards at maxHeight while computing clearance', () => {
        expect(
            findNoticePlacement({
                cardHeight: 400,
                dialog: { left: 210, right: 1070, top: 16, bottom: 704 },
                viewportWidth: 1280,
                viewportHeight: 720,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 180, topClearance: 200 });
    });

    it('stays top-docked when already docked and shorter, yet moves to a side when space opens', () => {
        const shortCenteredDialog = { left: 200, right: 824, top: 180, bottom: 460 };

        expect(
            findNoticePlacement({
                cardHeight: 48,
                dialog: shortCenteredDialog,
                viewportWidth: 1024,
                viewportHeight: 768,
                currentlyDockedTop: false,
            })
        ).toEqual({ kind: 'rest' });

        expect(
            findNoticePlacement({
                cardHeight: 48,
                dialog: shortCenteredDialog,
                viewportWidth: 1024,
                viewportHeight: 768,
                currentlyDockedTop: true,
            })
        ).toEqual({ kind: 'top-dock', maxHeight: 180, topClearance: 68 });

        expect(
            findNoticePlacement({
                cardHeight: 48,
                dialog: shortCenteredDialog,
                viewportWidth: 1200,
                viewportHeight: 768,
                currentlyDockedTop: true,
            })
        ).toEqual({ kind: 'side-right' });

        expect(
            findNoticePlacement({
                cardHeight: 48,
                dialog: { left: 360, right: 1000, top: 180, bottom: 460 },
                viewportWidth: 1024,
                viewportHeight: 768,
                currentlyDockedTop: true,
            })
        ).toEqual({ kind: 'side-left' });
    });
});

describe('noticePlacementStyle', () => {
    it('returns placement styles for all four kinds', () => {
        expect(noticePlacementStyle({ kind: 'rest' })).toBeUndefined();
        expect(noticePlacementStyle({ kind: 'side-right' })).toBeUndefined();
        expect(noticePlacementStyle({ kind: 'side-left' })).toEqual({ left: 12, right: 'auto' });
        expect(noticePlacementStyle({ kind: 'top-dock', maxHeight: 180, topClearance: 80 })).toEqual({
            top: 12,
            bottom: 'auto',
            left: '50%',
            right: 'auto',
            transform: 'translateX(-50%)',
            width: 'min(640px, calc(100vw - 24px))',
            maxWidth: 'none',
            maxHeight: 180,
        });
    });
});

describe('isSameNoticePlacement', () => {
    it('distinguishes equal and unequal placements', () => {
        expect(isSameNoticePlacement(undefined, undefined)).toBe(true);
        expect(isSameNoticePlacement(undefined, { kind: 'rest' })).toBe(false);
        expect(isSameNoticePlacement({ kind: 'rest' }, undefined)).toBe(false);
        expect(isSameNoticePlacement({ kind: 'side-right' }, { kind: 'side-right' })).toBe(true);
        expect(isSameNoticePlacement({ kind: 'side-right' }, { kind: 'side-left' })).toBe(false);
        expect(
            isSameNoticePlacement(
                { kind: 'top-dock', maxHeight: 180, topClearance: 80 },
                { kind: 'top-dock', maxHeight: 180, topClearance: 80 }
            )
        ).toBe(true);
        expect(
            isSameNoticePlacement(
                { kind: 'top-dock', maxHeight: 180, topClearance: 80 },
                { kind: 'top-dock', maxHeight: 160, topClearance: 80 }
            )
        ).toBe(false);
        expect(
            isSameNoticePlacement(
                { kind: 'top-dock', maxHeight: 180, topClearance: 80 },
                { kind: 'top-dock', maxHeight: 180, topClearance: 68 }
            )
        ).toBe(false);
    });
});
