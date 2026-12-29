import { describe, it, expect } from 'vitest';

import {
    TIMELINE_MINIMAP_MIN_HEIGHT,
    TIMELINE_MINIMAP_MAX_HEIGHT,
    TIMELINE_MINIMAP_DEFAULT_HEIGHT,
    TIMELINE_MINIMAP_COMPACT_HEIGHT,
    getTimelineMinimapDisplayHeight,
    normalizeTimelineMinimapHeight,
} from '../timelineMinimapHeight';

describe('getTimelineMinimapDisplayHeight', () => {
    it.each([
        { stored: 0, shown: 18 },
        { stored: 28, shown: 18 },
        { stored: 28.4, shown: 18 },
        { stored: 29, shown: 29 },
        { stored: 96, shown: 96 },
        { stored: 500, shown: 160 },
        { stored: Number.NaN, shown: 18 },
    ])('shows a stored height of $stored at $shown pixels', ({ stored, shown }) => {
        expect(getTimelineMinimapDisplayHeight(stored)).toBe(shown);
    });

    it('is compact at the 18px the strip rests at, and leaves its own answer alone', () => {
        expect(TIMELINE_MINIMAP_COMPACT_HEIGHT).toBe(18);
        expect(getTimelineMinimapDisplayHeight(TIMELINE_MINIMAP_COMPACT_HEIGHT)).toBe(18);
    });
});

describe('normalizeTimelineMinimapHeight', () => {
    it('should return the value unchanged when already in range', () => {
        expect(normalizeTimelineMinimapHeight(80)).toBe(80);
    });

    it('should round fractional values to the nearest integer', () => {
        expect(normalizeTimelineMinimapHeight(79.6)).toBe(80);
        expect(normalizeTimelineMinimapHeight(79.4)).toBe(79);
    });

    it('should clamp values below the minimum up to the minimum', () => {
        expect(normalizeTimelineMinimapHeight(1)).toBe(TIMELINE_MINIMAP_MIN_HEIGHT);
        expect(normalizeTimelineMinimapHeight(0)).toBe(TIMELINE_MINIMAP_MIN_HEIGHT);
    });

    it('should clamp values above the maximum down to the maximum', () => {
        expect(normalizeTimelineMinimapHeight(500)).toBe(TIMELINE_MINIMAP_MAX_HEIGHT);
    });

    it('should fall back to the default height for a non-number value', () => {
        expect(normalizeTimelineMinimapHeight('80')).toBe(TIMELINE_MINIMAP_DEFAULT_HEIGHT);
        expect(normalizeTimelineMinimapHeight(undefined)).toBe(TIMELINE_MINIMAP_DEFAULT_HEIGHT);
        expect(normalizeTimelineMinimapHeight(null)).toBe(TIMELINE_MINIMAP_DEFAULT_HEIGHT);
    });

    it('should fall back to the default height for a non-finite number', () => {
        expect(normalizeTimelineMinimapHeight(Number.NaN)).toBe(TIMELINE_MINIMAP_DEFAULT_HEIGHT);
        expect(normalizeTimelineMinimapHeight(Number.POSITIVE_INFINITY)).toBe(TIMELINE_MINIMAP_DEFAULT_HEIGHT);
    });

    it('should treat the minimum height as the default', () => {
        expect(TIMELINE_MINIMAP_DEFAULT_HEIGHT).toBe(TIMELINE_MINIMAP_MIN_HEIGHT);
    });
});
