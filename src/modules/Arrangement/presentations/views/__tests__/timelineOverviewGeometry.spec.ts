import { describe, expect, it } from 'vitest';

import {
    getTimelineOverviewFrame,
    getTimelineOverviewJumpLeft,
    getTimelineOverviewScale,
    getTimelineOverviewScrollX,
    getTimelineOverviewX,
} from '../timelineOverviewGeometry';

/** A 400px strip over a 256-beat song at 12px/beat, with 240px (20 beats) of it in view. */
const base = { stripWidth: 400, contentWidth: 3072, viewportWidth: 240, pixelsPerBeat: 12 };

describe('getTimelineOverviewScale', () => {
    it('stands the strip for the scroll range', () => {
        const scale = getTimelineOverviewScale(base);

        expect(getTimelineOverviewX(scale, 0)).toBe(0);
        expect(getTimelineOverviewX(scale, 128)).toBeCloseTo(200, 6);
        expect(getTimelineOverviewX(scale, 256)).toBeCloseTo(400, 6);
    });

    it('keeps the same proportion at another zoom', () => {
        const scale = getTimelineOverviewScale({ ...base, contentWidth: 256 * 40, pixelsPerBeat: 40 });

        expect(getTimelineOverviewX(scale, 64)).toBeCloseTo(100, 6);
    });

    it('covers a song longer than the 256-beat floor end to end', () => {
        const scale = getTimelineOverviewScale({ ...base, contentWidth: 1024 * 12 });

        expect(getTimelineOverviewX(scale, 1024)).toBeCloseTo(400, 6);
        expect(getTimelineOverviewX(scale, 512)).toBeCloseTo(200, 6);
    });

    it('is never narrower than what is in view', () => {
        const scale = getTimelineOverviewScale({ ...base, viewportWidth: 6000 });

        expect(getTimelineOverviewFrame(scale, 0)).toEqual({ left: 0, width: 400 });
        // The song's 3072px stand in their share of the strip, not across all of it, and nothing scrolls.
        expect(getTimelineOverviewX(scale, 256)).toBeCloseTo((3072 / 6000) * 400, 6);
        expect(scale.maxScrollX).toBe(0);
    });
});

describe('getTimelineOverviewFrame', () => {
    it('covers the visible part', () => {
        const scale = getTimelineOverviewScale(base);
        const frame = getTimelineOverviewFrame(scale, 48 * 12);

        expect(frame.left).toBeCloseTo(75, 6);
        expect(frame.width).toBeCloseTo(31.25, 6);
    });

    it('spans the strip when everything is in view', () => {
        const scale = getTimelineOverviewScale({ ...base, viewportWidth: 3072 });

        expect(getTimelineOverviewFrame(scale, 0)).toEqual({ left: 0, width: 400 });
    });

    it('is never narrower than 12px, and reaches both ends of the strip', () => {
        const scale = getTimelineOverviewScale({ ...base, contentWidth: 100_000, viewportWidth: 100 });

        expect(getTimelineOverviewFrame(scale, 0)).toEqual({ left: 0, width: 12 });
        const atEnd = getTimelineOverviewFrame(scale, 100_000 - 100);
        expect(atEnd.width).toBe(12);
        expect(atEnd.left).toBeCloseTo(388, 6);
    });

    it('never leaves the strip when the scroll is beyond either end', () => {
        const scale = getTimelineOverviewScale(base);

        expect(getTimelineOverviewFrame(scale, -500).left).toBe(0);
        const beyond = getTimelineOverviewFrame(scale, 1e9);
        expect(beyond.left + beyond.width).toBeCloseTo(400, 6);
    });

    it('stays finite before the strip is measured', () => {
        const scale = getTimelineOverviewScale({ ...base, stripWidth: 0 });

        expect(getTimelineOverviewFrame(scale, 100)).toEqual({ left: 0, width: 0 });
        expect(getTimelineOverviewScrollX(scale, 50)).toBe(0);
    });
});

describe('getTimelineOverviewScrollX', () => {
    it.each([
        { name: 'at its true width', input: base },
        { name: 'floored to 12px', input: { ...base, contentWidth: 100_000, viewportWidth: 100 } },
    ])('covers the whole range as the frame travels the strip, $name', ({ input }) => {
        const scale = getTimelineOverviewScale(input);
        const travel = input.stripWidth - getTimelineOverviewFrame(scale, 0).width;
        const maxScrollX = input.contentWidth - input.viewportWidth;

        expect(getTimelineOverviewScrollX(scale, 0)).toBe(0);
        expect(getTimelineOverviewScrollX(scale, travel)).toBeCloseTo(maxScrollX, 6);
        expect(getTimelineOverviewScrollX(scale, travel / 2)).toBeCloseTo(maxScrollX / 2, 6);
        expect(getTimelineOverviewScrollX(scale, -20)).toBe(0);
        expect(getTimelineOverviewScrollX(scale, 10_000)).toBeCloseTo(maxScrollX, 6);
    });
});

describe('getTimelineOverviewJumpLeft', () => {
    it('centres the frame on the point clicked', () => {
        const scale = getTimelineOverviewScale(base);

        expect(getTimelineOverviewJumpLeft(scale, 200)).toBeCloseTo(200 - 31.25 / 2, 6);
    });

    it('keeps the frame inside the strip near either end', () => {
        const scale = getTimelineOverviewScale(base);

        expect(getTimelineOverviewJumpLeft(scale, 2)).toBe(0);
        expect(getTimelineOverviewJumpLeft(scale, 399)).toBeCloseTo(400 - 31.25, 6);
    });
});
