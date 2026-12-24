import { describe, expect, it, vi } from 'vitest';

import { getArrangementChromeHeight, getArrangementMinimumHeight } from '../arrangementLayout';

vi.mock('#/modules/Arrangement/presentations/views', () => ({
    getArrangementBarHeight: (sectionCount: number) => (sectionCount > 0 ? 22 : 0),
    BEAT_RULER_HEIGHT: 18,
    TIMELINE_HORIZONTAL_SCROLLBAR_HEIGHT: 10,
    getAdjustmentLayerStripHeight: (layerCount: number) => (layerCount > 0 ? 28 + layerCount * 18 : 0),
}));

vi.mock('../Timeline/ChordTrackLane', () => ({
    CHORD_TRACK_LANE_HEIGHT: 26,
}));

const bareChrome = { sectionCount: 1, adjustmentLayerCount: 0, hasChords: false };

/** The frame around the arrangement, above and below it. */
const FRAME = 2 * 5;

describe('getArrangementChromeHeight', () => {
    it('is the arrangement bar plus the beat ruler when nothing optional is shown', () => {
        expect(getArrangementChromeHeight(bareChrome)).toBe(22 + 18);
    });

    it('has no bar while the project has no section', () => {
        expect(getArrangementChromeHeight({ ...bareChrome, sectionCount: 0 })).toBe(18);
    });

    it.each([
        ['adjustment layers', { adjustmentLayerCount: 2 }, 28 + 2 * 18],
        ['the chord lane', { hasChords: true }, 26],
    ])('adds the height of %s', (_name, change, added) => {
        expect(getArrangementChromeHeight({ ...bareChrome, ...change })).toBe(22 + 18 + added);
    });
});

describe('getArrangementMinimumHeight', () => {
    const shown = { ...bareChrome, minimapHeight: null, surfaceMinimumHeight: 64, scratchPadHeight: 0 };

    it('is the chrome, one track row, the horizontal scrollbar strip and the frame', () => {
        expect(getArrangementMinimumHeight(shown)).toBe(22 + 18 + 64 + 10 + FRAME);
    });

    it('reserves the minimap strip in place of the scrollbar, not as well as it', () => {
        expect(getArrangementMinimumHeight({ ...shown, minimapHeight: 48 })).toBe(22 + 18 + 64 + 48 + FRAME);
    });

    it('adds an open scratch pad', () => {
        expect(getArrangementMinimumHeight({ ...shown, scratchPadHeight: 150 })).toBe(22 + 18 + 64 + 10 + 150 + FRAME);
    });

    it('sums every optional strip with the row, the scrollbar, the pad and the frame', () => {
        expect(
            getArrangementMinimumHeight({
                sectionCount: 1,
                adjustmentLayerCount: 1,
                minimapHeight: 28,
                hasChords: true,
                surfaceMinimumHeight: 26,
                scratchPadHeight: 100,
            })
        ).toBe(22 + 46 + 18 + 26 + 26 + 28 + 100 + FRAME);
    });
});
