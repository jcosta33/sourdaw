import { describe, expect, it, vi } from 'vitest';

import {
    CLIP_LABEL_ASCENT_CSS_PX,
    CLIP_LABEL_BLOCK_HEIGHT_CSS_PX,
    CLIP_LABEL_DESCENT_CSS_PX,
    computeClipLabelLayout,
    fitClipLabel,
} from '../clipLabel';

// This layout is the single contract the Canvas2D and WebGPU timeline backends
// both draw clip names from: 6 px in from the left, 4 px clear of the right,
// baseline 14 px down. Pinning them here is what stops the two backends
// drifting into different-looking labels.
describe('computeClipLabelLayout', () => {
    it('insets the name from the clip edge and puts the baseline below the track top', () => {
        const layout = computeClipLabelLayout({ clipXCssPx: 200, clipWidthCssPx: 100, trackYCssPx: 48 });

        expect(layout.visible).toBe(true);
        expect(layout.xCssPx).toBe(206);
        expect(layout.baselineYCssPx).toBe(62);
        expect(layout.maxWidthCssPx).toBe(90);
    });

    it('tracks the clip as it scrolls, rather than pinning the name to the viewport', () => {
        const onscreen = computeClipLabelLayout({ clipXCssPx: 200, clipWidthCssPx: 100, trackYCssPx: 0 });
        const scrolledLeft = computeClipLabelLayout({ clipXCssPx: -40, clipWidthCssPx: 100, trackYCssPx: 0 });

        expect(onscreen.xCssPx).toBe(206);
        expect(scrolledLeft.xCssPx).toBe(-34);
    });

    it('reserves descender room below the baseline in the label block', () => {
        const layout = computeClipLabelLayout({ clipXCssPx: 0, clipWidthCssPx: 100, trackYCssPx: 48 });

        expect(layout.blockTopYCssPx).toBe(layout.baselineYCssPx - CLIP_LABEL_ASCENT_CSS_PX);
        expect(layout.blockTopYCssPx + CLIP_LABEL_BLOCK_HEIGHT_CSS_PX).toBe(
            layout.baselineYCssPx + CLIP_LABEL_DESCENT_CSS_PX
        );
    });

    it('gives the name less room as zoom decreases', () => {
        const wide = computeClipLabelLayout({ clipXCssPx: 0, clipWidthCssPx: 200, trackYCssPx: 0 });
        const narrow = computeClipLabelLayout({ clipXCssPx: 0, clipWidthCssPx: 40, trackYCssPx: 0 });

        expect(wide.maxWidthCssPx).toBe(190);
        expect(narrow.maxWidthCssPx).toBe(30);
        expect(narrow.visible).toBe(true);
    });

    it('reports the name invisible once the clip is narrower than its own insets', () => {
        // A non-positive `maxWidth` makes Canvas2D's `fillText` paint nothing,
        // so both backends must agree there is no label to draw at this width.
        expect(computeClipLabelLayout({ clipXCssPx: 0, clipWidthCssPx: 10, trackYCssPx: 0 }).visible).toBe(false);
        expect(computeClipLabelLayout({ clipXCssPx: 0, clipWidthCssPx: 4, trackYCssPx: 0 }).visible).toBe(false);
        expect(computeClipLabelLayout({ clipXCssPx: 0, clipWidthCssPx: 11, trackYCssPx: 0 }).visible).toBe(true);
    });
});

describe('fitClipLabel', () => {
    /** A context in which every character is 10 px wide. */
    const measurer = (font: string) => ({
        font,
        measureText: vi.fn((text: string) => ({ width: text.length * 10 }) as TextMetrics),
    });

    it('leaves a name that fits', () => {
        expect(fitClipLabel(measurer('fits'), 'Bass', 40)).toBe('Bass');
    });

    it('ends a long name in an ellipsis within the width', () => {
        expect(fitClipLabel(measurer('long'), 'Lead Vocal', 70)).toBe('Lead V…');
    });

    it('gives nothing when not even the ellipsis fits', () => {
        expect(fitClipLabel(measurer('tiny'), 'Lead Vocal', 8)).toBe('');
    });

    it('draws no name when not even one letter fits before the ellipsis', () => {
        expect(fitClipLabel(measurer('lone'), 'Lead Vocal', 19)).toBe('');
        expect(fitClipLabel(measurer('lone'), 'Lead Vocal', 20)).toBe('L…');
        expect(fitClipLabel(measurer('lone rtl'), 'שלום עולם', 20)).toBe('');
        expect(fitClipLabel(measurer('lone rtl'), 'שלום עולם', 30)).toBe('ש…\u200F');
        expect(fitClipLabel(measurer('lone cluster'), '\u{1F468}\u200D\u{1F469} pair', 30)).toBe('');
    });

    it('draws no name when only the mark before it fits', () => {
        expect(fitClipLabel(measurer('mark'), '⧉ Lead Vocal', 30)).toBe('');
        expect(fitClipLabel(measurer('mark'), '⧉ Lead Vocal', 40)).toBe('⧉ L…');
    });

    it('cuts between grapheme clusters, never inside one', () => {
        // A family of three is one cluster of eight code units, and an accented e is one of two.
        const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';

        expect(fitClipLabel(measurer('family'), `ab${family}cd`, 80)).toBe('ab…');
        expect(fitClipLabel(measurer('accent'), 'abe\u0301fgh', 40)).toBe('ab…');
    });

    it('keeps the ellipsis of a right-to-left name at its reading end', () => {
        // The mark after the ellipsis makes a left-to-right canvas lay it out with the Hebrew before it.
        expect(fitClipLabel(measurer('rtl'), '12 שלום עולם', 90)).toBe('12 שלום…\u200F');
        expect(fitClipLabel(measurer('ltr'), 'Vox שלום עולם', 60)).toBe('Vox ש…');
    });

    it('fits a width a rounding error short of a whole pixel as that pixel', () => {
        expect(fitClipLabel(measurer('noise'), 'abcdefgh', 49.9999999)).toBe('abcd…');
    });

    it('measures a name once for the same font and width', () => {
        const context = measurer('cached');

        fitClipLabel(context, 'Drums', 100);
        fitClipLabel(context, 'Drums', 100);

        expect(context.measureText).toHaveBeenCalledTimes(1);
    });
});
