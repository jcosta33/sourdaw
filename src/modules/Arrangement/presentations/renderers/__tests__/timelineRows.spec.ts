import { describe, expect, it } from 'vitest';

import { type ClipRenderModel } from '../../../models/TimelineRenderModel';
import {
    clipNameRoom,
    drawnClipLeft,
    drawnClipRight,
    forEachBodySegment,
    getRowStacking,
    takeBoxHeight,
    takeNameShows,
    takeRowHeight,
} from '../timelineRows';

describe('takeRowHeight', () => {
    it.each([
        [25, 1, 16],
        [25, 3, 23 / 3],
        [25, 12, 23 / 12],
        [40, 1, 16],
        [40, 2, 16],
        [40, 3, 38 / 3],
        [40, 12, 38 / 12],
        [80, 3, 16],
        [80, 4, 16],
        [80, 5, 15.6],
        [80, 12, 6.5],
    ])('gives a %d px lane with %d takes rows of %d px', (laneHeight, takes, rowHeight) => {
        expect(takeRowHeight(laneHeight, takes)).toBeCloseTo(rowHeight);
    });

    it('keeps the box of a row thinner than a pixel from turning inside out', () => {
        expect(takeBoxHeight(16)).toBe(15);
        expect(takeBoxHeight(takeRowHeight(25, 40))).toBeGreaterThan(0);
    });
});

describe('takeNameShows', () => {
    const named = (laneHeight: number, takes: number) =>
        Array.from({ length: takes }, (_unused, index) =>
            takeNameShows(laneHeight, takeRowHeight(laneHeight, takes), index)
        );

    it.each([
        // The clip name's band ends 18 px down the lane.
        { laneHeight: 40, takes: 2, shown: [true, false] },
        { laneHeight: 30, takes: 1, shown: [false] },
        { laneHeight: 36, takes: 1, shown: [true] },
        { laneHeight: 80, takes: 3, shown: [true, true, true] },
        // Rows too thin for text of their own.
        { laneHeight: 40, takes: 3, shown: [false, false, false] },
    ])('names the takes of a $laneHeight px lane with $takes below the clip name', ({ laneHeight, takes, shown }) => {
        expect(named(laneHeight, takes)).toEqual(shown);
    });
});

const clipOf = (id: string, startBeat: number, endBeat: number): ClipRenderModel => ({
    id,
    startBeat,
    endBeat,
    name: id,
    type: 'audio',
    muted: false,
    midiNotes: [],
    fadeInBeats: 0,
    fadeOutBeats: 0,
});

const spansOf = (spans: readonly { startBeat: number; endBeat: number }[] | undefined) =>
    (spans ?? []).map((span) => [span.startBeat, span.endBeat]);

describe('getRowStacking', () => {
    it('has nothing to say about a row whose clips only touch, in any order', () => {
        expect(getRowStacking([clipOf('a', 0, 4), clipOf('b', 4, 8)])).toBeNull();
        expect(getRowStacking([clipOf('b', 4, 8), clipOf('a', 0, 4)])).toBeNull();
        expect(getRowStacking([clipOf('a', 0, 0.1 + 0.2), clipOf('b', 0.3, 1)])).toBeNull();
    });

    it('gives a crossfade to the later-drawn clip and leaves no end uncovered under it', () => {
        const [under, over] = getRowStacking([clipOf('a', 0, 5), clipOf('b', 4, 8)])!;

        expect(spansOf(under?.covers)).toEqual([]);
        expect(spansOf(under?.coveredBy)).toEqual([[4, 5]]);
        expect(under?.endCovered).toBe(true);
        expect(spansOf(over?.covers)).toEqual([[4, 5]]);
        expect(over?.endCovered).toBe(false);
    });

    it('gives a clip inside another its whole length, and no gap at its covered end', () => {
        const [outer, inner] = getRowStacking([clipOf('a', 0, 8), clipOf('b', 2, 4)])!;

        expect(spansOf(outer?.coveredBy)).toEqual([[2, 4]]);
        expect(outer?.endCovered).toBe(false);
        expect(spansOf(inner?.covers)).toEqual([[2, 4]]);
        expect(inner?.endCovered).toBe(true);
    });

    it('covers each of three clips on one spot once', () => {
        const rows = getRowStacking([clipOf('a', 0, 4), clipOf('b', 0, 4), clipOf('c', 0, 4)])!;

        expect(rows.map((row) => spansOf(row?.covers))).toEqual([[], [[0, 4]], [[0, 4]]]);
        expect(rows.map((row) => row?.endCovered ?? false)).toEqual([false, false, false]);
    });

    it('joins spans that touch, whatever order the clips are drawn in', () => {
        const rows = getRowStacking([clipOf('b', 4, 8), clipOf('a', 0, 4), clipOf('c', 2, 6)])!;

        expect(spansOf(rows[2]?.covers)).toEqual([[2, 6]]);
        expect(spansOf(rows[0]?.coveredBy)).toEqual([[4, 6]]);
        expect(spansOf(rows[1]?.coveredBy)).toEqual([[2, 4]]);
    });

    it('answers a repeat of the same array from its cache', () => {
        const clips = [clipOf('a', 0, 5), clipOf('b', 4, 8)];

        expect(getRowStacking(clips)).toBe(getRowStacking(clips));
    });

    it('stacks a row of 5,000 clips under one long clip', () => {
        const clips = [clipOf('bed', 0, 5000), ...Array.from({ length: 4999 }, (_u, i) => clipOf(`c${i}`, i, i + 1))];

        const rows = getRowStacking(clips)!;

        expect(spansOf(rows[0]?.coveredBy)).toEqual([[0, 4999]]);
        expect(spansOf(rows[4999]?.covers)).toEqual([[4998, 4999]]);
    });
});

describe('drawn clip edges', () => {
    const ratios = [0.8, 1, 1.25, 1.5, 2, 3];
    const gapAt = (dpr: number) => Math.max(1, Math.round(dpr));

    it.each(ratios)('leaves one whole-pixel gap between neighbours at ratio %d, at any zoom and scroll', (dpr) => {
        for (const pixelsPerBeat of [3.3, 12, 27.3, 191.7]) {
            for (let step = 0; step < 40; step++) {
                const view = { pixelsPerBeat, viewportStartBeat: step * 0.0371 };
                const first = drawnClipRight(1.3, 9.7, view, dpr, false);
                const second = drawnClipLeft(9.7, view, dpr);

                expect(Number.isInteger(first)).toBe(true);
                expect(second - first).toBe(gapAt(dpr));
            }
        }
    });

    it.each(ratios)('keeps a clip under 3 px at least 1 CSS px and 1 device px at ratio %d', (dpr) => {
        const view = { pixelsPerBeat: 10, viewportStartBeat: 0.013 };

        const width = drawnClipRight(2, 2.05, view, dpr, false) - drawnClipLeft(2, view, dpr);

        expect(width).toBeGreaterThanOrEqual(Math.max(1, dpr));
        expect(Number.isInteger(width)).toBe(true);
    });

    it('takes no gap where another clip covers the end', () => {
        const view = { pixelsPerBeat: 25, viewportStartBeat: 0 };

        expect(drawnClipRight(0, 4, view, 1, true)).toBe(100);
        expect(drawnClipRight(0, 4, view, 1, false)).toBe(99);
    });

    it.each(ratios)('changes a clip width by no more than one pixel while scrolling at ratio %d', (dpr) => {
        const widths = new Set<number>();
        for (let step = 0; step < 200; step++) {
            // Far left of the view at the last steps.
            const view = { pixelsPerBeat: 27.3, viewportStartBeat: step * 13.011 };
            widths.add(drawnClipRight(1.1, 3000.7, view, dpr, false) - drawnClipLeft(1.1, view, dpr));
        }

        expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    });
});

describe('forEachBodySegment', () => {
    const view = { pixelsPerBeat: 25, viewportStartBeat: 0.01 };
    const segmentsOf = (covers: { startBeat: number; endBeat: number }[], left: number, right: number) => {
        const segments: [number, number, boolean][] = [];
        forEachBodySegment(covers, view, 1.25, left, right, (from, to, covering) => {
            segments.push([from, to, covering]);
        });
        return segments;
    };

    it('splits a body on whole device pixels with neither a gap nor an overlap', () => {
        const left = drawnClipLeft(0, view, 1.25);
        const right = drawnClipRight(0, 8, view, 1.25, false);

        const segments = segmentsOf(
            [
                { startBeat: 0, endBeat: 1.3 },
                { startBeat: 2.7, endBeat: 4.11 },
                { startBeat: 7, endBeat: 8 },
            ],
            left,
            right
        );

        expect(segments.map(([, , covering]) => covering)).toEqual([true, false, true, false, true]);
        expect(segments[0]![0]).toBe(left);
        expect(segments.at(-1)![1]).toBe(right);
        for (const [index, [from, to]] of segments.entries()) {
            expect(Number.isInteger(from) && Number.isInteger(to)).toBe(true);
            expect(to).toBeGreaterThan(from);
            expect(from).toBe(index === 0 ? left : segments[index - 1]![1]);
        }
    });
});

describe('clipNameRoom', () => {
    const view = { pixelsPerBeat: 25, viewportStartBeat: 0 };
    const stackedOver = (covered: ClipRenderModel, over: ClipRenderModel) => getRowStacking([covered, over])?.[0];

    it('gives an uncovered clip its musical width less the gap, wherever the view starts', () => {
        const clip = clipOf('a', 0.3, 4.3);

        expect(clipNameRoom(clip, undefined, view, 1, 6)).toBeCloseTo(99);
        expect(clipNameRoom(clip, undefined, { ...view, viewportStartBeat: 0.0173 }, 1, 6)).toBeCloseTo(99);
    });

    it('stops the name where the first clip above starts', () => {
        const clip = clipOf('a', 0, 8);

        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 2, 4)), view, 1, 6)).toBeCloseTo(50);
    });

    it('leaves no room when the start of the name is covered', () => {
        const clip = clipOf('a', 0, 8);

        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 0, 4)), view, 1, 6)).toBe(0);
        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 0.2, 4)), view, 1, 6)).toBe(0);
    });

    it('looks past a clip that only covers the inset before the name', () => {
        const clip = clipOf('a', 4, 8);

        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 0, 4.1)), view, 1, 6)).toBeCloseTo(99);
    });
});
