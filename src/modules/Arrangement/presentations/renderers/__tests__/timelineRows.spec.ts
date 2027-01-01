import { describe, expect, it, vi } from 'vitest';

import { type ClipRenderModel, type TrackRenderModel } from '../../../models/TimelineRenderModel';
import {
    clipNameRoom,
    drawnClipLeft,
    drawnClipRight,
    forEachBodySegment,
    getRowStacking,
    hasInlineMidiContent,
    inlineMidiUnderTakeLabel,
    takeBox,
    takeBoxHeight,
    takeLabelBackingBox,
    takeLabelInkSpan,
    takeLinePixels,
    takeNameLayout,
    takeNameShows,
    takeRowHeight,
} from '../timelineRows';

describe('takeRowHeight', () => {
    it.each([
        // Under 26 px there are less than 6 px below the clip name, so takes get the lowest 6.
        [18.75, 1, 6],
        [25, 1, 6],
        [25, 3, 2],
        [40, 1, 16],
        [40, 2, 10],
        [40, 3, 20 / 3],
        [64, 3, 44 / 3],
        [80, 3, 16],
        [80, 4, 15],
        [80, 12, 5],
    ])('gives a %d px lane with %d takes rows of %d px', (laneHeight, takes, rowHeight) => {
        expect(takeRowHeight(laneHeight, takes)).toBeCloseTo(rowHeight);
    });

    it('keeps the box of a row thinner than a pixel from turning inside out', () => {
        expect(takeBoxHeight(16)).toBe(15);
        expect(takeBoxHeight(takeRowHeight(25, 40))).toBeGreaterThan(0);
    });
});

describe('takeNameShows', () => {
    it.each([
        { laneHeight: 40, takes: 1, shown: true },
        { laneHeight: 40, takes: 2, shown: false },
        { laneHeight: 30, takes: 1, shown: false },
        { laneHeight: 34, takes: 1, shown: true },
        { laneHeight: 64, takes: 3, shown: true },
    ])('names $takes takes of a $laneHeight px lane only from 14 px a row', ({ laneHeight, takes, shown }) => {
        expect(takeNameShows(takeRowHeight(laneHeight, takes))).toBe(shown);
    });
});

const clipOf = (id: string, startBeat: number, endBeat: number): ClipRenderModel => ({
    id,
    startBeat,
    endBeat,
    name: id,
    color: '#446688',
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

    it('sorts nothing for a row whose only clip out of time order is its last and meets none', () => {
        const sort = vi.spyOn(Array.prototype, 'sort');

        const stacking = getRowStacking([clipOf('a', 4, 8), clipOf('b', 8, 12), clipOf('dragged', 0, 4)]);

        expect(stacking).toBeNull();
        expect(sort).not.toHaveBeenCalled();
        sort.mockRestore();
    });

    it('still stacks a row whose last clip is dropped onto an earlier one', () => {
        const rows = getRowStacking([clipOf('a', 4, 8), clipOf('b', 8, 12), clipOf('dragged', 0, 5)])!;

        expect(spansOf(rows[2]?.covers)).toEqual([[4, 5]]);
    });

    it('calls filter, slice and map no more often for a longer row that it stacks', () => {
        const callsFor = (count: number): number[] => {
            // Each clip reaches into the next, so the row is stacked.
            const clips = Array.from({ length: count }, (_unused, index) => clipOf(`c${index}`, index, index + 1.5));
            const spies = [
                vi.spyOn(Array.prototype, 'filter'),
                vi.spyOn(Array.prototype, 'slice'),
                vi.spyOn(Array.prototype, 'map'),
            ];

            getRowStacking(clips);

            const calls = spies.map((spy) => spy.mock.calls.length);
            for (const spy of spies) {
                spy.mockRestore();
            }
            return calls;
        };

        expect(callsFor(30)).toEqual(callsFor(3));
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
                const view = { pixelsPerBeat, viewportStartBeat: step * 0.0371, dpr };
                const first = drawnClipRight({ startBeat: 1.3, endBeat: 9.7 }, view, false);
                const second = drawnClipLeft(9.7, view);

                expect(Number.isInteger(first)).toBe(true);
                expect(second - first).toBe(gapAt(dpr));
            }
        }
    });

    it.each(ratios)('keeps a clip under 3 px at least 1 CSS px and 1 device px at ratio %d', (dpr) => {
        const view = { pixelsPerBeat: 10, viewportStartBeat: 0.013, dpr };

        const width = drawnClipRight({ startBeat: 2, endBeat: 2.05 }, view, false) - drawnClipLeft(2, view);

        expect(width).toBeGreaterThanOrEqual(Math.max(1, dpr));
        expect(Number.isInteger(width)).toBe(true);
        // And no wider than that: 1 CSS px, rounded up to whole device px.
        expect(width).toBe(Math.ceil(dpr));
    });

    it('takes no gap where another clip covers the end', () => {
        const view = { pixelsPerBeat: 25, viewportStartBeat: 0, dpr: 1 };

        expect(drawnClipRight({ startBeat: 0, endBeat: 4 }, view, true)).toBe(100);
        expect(drawnClipRight({ startBeat: 0, endBeat: 4 }, view, false)).toBe(99);
    });

    it.each(ratios)('changes a clip width by no more than one pixel while scrolling at ratio %d', (dpr) => {
        const widths = new Set<number>();
        for (let step = 0; step < 200; step++) {
            // Far left of the view at the last steps.
            const view = { pixelsPerBeat: 27.3, viewportStartBeat: step * 13.011, dpr };
            const clip = { startBeat: 1.1, endBeat: 3000.7 };
            widths.add(drawnClipRight(clip, view, false) - drawnClipLeft(1.1, view));
        }

        expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
    });
});

describe('forEachBodySegment', () => {
    const view = { pixelsPerBeat: 25, viewportStartBeat: 0.01, dpr: 1.25 };
    const segmentsOf = (covers: { startBeat: number; endBeat: number }[], left: number, right: number) => {
        const segments: [number, number, boolean][] = [];
        forEachBodySegment(covers, view, { left, right }, (from, to, covering) => {
            segments.push([from, to, covering]);
        });
        return segments;
    };

    it('splits a body on whole device pixels with neither a gap nor an overlap', () => {
        const left = drawnClipLeft(0, view);
        const right = drawnClipRight({ startBeat: 0, endBeat: 8 }, view, false);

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
    const view = { pixelsPerBeat: 25, viewportStartBeat: 0, dpr: 1 };
    const stackedOver = (covered: ClipRenderModel, over: ClipRenderModel) => getRowStacking([covered, over])?.[0];

    it('gives an uncovered clip its musical width less the gap, wherever the view starts', () => {
        const clip = clipOf('a', 0.3, 4.3);

        expect(clipNameRoom(clip, undefined, view, 6)).toBeCloseTo(99);
        expect(clipNameRoom(clip, undefined, { ...view, viewportStartBeat: 0.0173 }, 6)).toBeCloseTo(99);
    });

    it('stops the name where the first clip above starts', () => {
        const clip = clipOf('a', 0, 8);

        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 2, 4)), view, 6)).toBeCloseTo(50);
    });

    it('leaves no room when the start of the name is covered', () => {
        const clip = clipOf('a', 0, 8);

        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 0, 4)), view, 6)).toBe(0);
        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 0.2, 4)), view, 6)).toBe(0);
    });

    it('looks past a clip that only covers the inset before the name', () => {
        const clip = clipOf('a', 4, 8);

        expect(clipNameRoom(clip, stackedOver(clip, clipOf('b', 0, 4.1)), view, 6)).toBeCloseTo(99);
    });
});

describe('takeNameLayout', () => {
    it.each([1, 2])('keeps baseline at box.top + 12 on a 16 px row at ratio %d', (dpr) => {
        const view = { pixelsPerBeat: 25, viewportStartBeat: 0, dpr };
        const box = takeBox({ startBeat: 2, endBeat: 6 }, view, { laneBottom: 64 * dpr, rowHeight: 16 }, 0);

        const layout = takeNameLayout({ startBeat: 2, endBeat: 6 }, box, view);

        expect(layout.visible).toBe(true);
        expect(layout.baselineYCssPx).toBe(box.top / dpr + 12);
    });

    it.each([1, 2])('shifts baseline to box.top + 10 on the smallest 14 px row at ratio %d', (dpr) => {
        const view = { pixelsPerBeat: 25, viewportStartBeat: 0, dpr };
        const rowHeight = takeRowHeight(48, 2);
        expect(rowHeight).toBe(14);
        const box = takeBox({ startBeat: 2, endBeat: 6 }, view, { laneBottom: 48 * dpr, rowHeight }, 0);
        expect((box.bottom - box.top) / dpr).toBe(13);

        const layout = takeNameLayout({ startBeat: 2, endBeat: 6 }, box, view);

        expect(layout.visible).toBe(true);
        expect(layout.baselineYCssPx).toBe(box.top / dpr + 10);
        // 2 CSS px descenders stay inside the 1 CSS px bottom outline.
        expect(layout.baselineYCssPx + 2).toBeLessThanOrEqual(box.bottom / dpr - 1);
    });
});

describe('takeLabelInkSpan and takeLabelBackingBox', () => {
    it('expands overhanging glyph bounds and falls back when TextMetrics ink fields are non-finite', () => {
        const overhang = { width: 18, actualBoundingBoxLeft: 1.2, actualBoundingBoxRight: 19.3 };
        expect(takeLabelInkSpan(56, overhang, 2)).toEqual({ left: 109, right: 151 });

        const nonFinite = { width: 18, actualBoundingBoxLeft: Number.NaN, actualBoundingBoxRight: Number.NaN };
        expect(takeLabelInkSpan(56, nonFinite, 2)).toEqual({ left: 112, right: 148 });
    });

    it.each([
        { rowHeight: 16, selected: false, dpr: 1 },
        { rowHeight: 16, selected: true, dpr: 1 },
        { rowHeight: 16, selected: false, dpr: 2 },
        { rowHeight: 16, selected: true, dpr: 2 },
        { rowHeight: 14, selected: false, dpr: 1 },
        { rowHeight: 14, selected: true, dpr: 1 },
        { rowHeight: 14, selected: false, dpr: 2 },
        { rowHeight: 14, selected: true, dpr: 2 },
    ])(
        'clamps inside the take outline for rowHeight $rowHeight selected $selected at dpr $dpr',
        ({ rowHeight, selected, dpr }) => {
            const view = { pixelsPerBeat: 25, viewportStartBeat: 0, dpr };
            const box = takeBox({ startBeat: 2, endBeat: 6 }, view, { laneBottom: 64 * dpr, rowHeight }, 0);
            const line = takeLinePixels(selected, dpr);
            const layout = takeNameLayout({ startBeat: 2, endBeat: 6 }, box, view);
            const metrics = { width: 22, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 22 };
            const labelX = takeLabelInkSpan(layout.xCssPx, metrics, dpr);

            const backing = takeLabelBackingBox(box, line, labelX, dpr)!;

            expect(backing).not.toBeNull();
            expect(backing.left).toBeGreaterThanOrEqual(box.left + line);
            expect(backing.right).toBeLessThanOrEqual(box.right - line);
            expect(backing.top).toBe(box.top + line);
            expect(backing.bottom).toBe(box.bottom - line);
        }
    );

    it('clamps partial overhang and returns null when the box has no interior or the label lies outside it', () => {
        const span = { left: 10, right: 20 };
        const partialBox = { left: 50, right: 80, top: 20, bottom: 35 };
        const partial = takeLabelBackingBox(partialBox, 1, { left: 45, right: 85 }, 1);
        expect(partial).toEqual({ left: 51, right: 79, top: 21, bottom: 34 });

        expect(takeLabelBackingBox({ left: 10, right: 12, top: 20, bottom: 30 }, 1, span, 1)).toBeNull();
        expect(takeLabelBackingBox({ left: 10, right: 50, top: 20, bottom: 22 }, 1, span, 1)).toBeNull();
        const wideBox = { left: 50, right: 100, top: 20, bottom: 35 };
        expect(takeLabelBackingBox(wideBox, 1, { left: 0, right: 10 }, 1)).toBeNull();
    });
});

describe('hasInlineMidiContent and inlineMidiUnderTakeLabel', () => {
    const view = { pixelsPerBeat: 25, viewportStartBeat: 0, dpr: 1 };
    const trackWith = (clips: ClipRenderModel[], height = 64): TrackRenderModel => ({
        id: 't0',
        index: 0,
        name: 'MIDI',
        kind: 'midi',
        color: '#336699',
        muted: false,
        soloed: false,
        height,
        clips,
        automationMode: 'read',
    });

    const inlineMidi = (overrides: Partial<ClipRenderModel> = {}): ClipRenderModel => ({
        ...clipOf('m', 0, 8),
        type: 'midi',
        isInlineEditing: true,
        ...overrides,
    });

    it('recognises only non-generating inline-edited MIDI clips with positive span', () => {
        expect(hasInlineMidiContent(trackWith([inlineMidi()]))).toBe(true);
        expect(hasInlineMidiContent(trackWith([inlineMidi({ isInlineEditing: false })]))).toBe(false);
        expect(hasInlineMidiContent(trackWith([inlineMidi({ generating: true })]))).toBe(false);
        expect(hasInlineMidiContent(trackWith([inlineMidi({ endBeat: 0 })]))).toBe(false);
        expect(hasInlineMidiContent(trackWith([{ ...clipOf('a', 0, 8), isInlineEditing: true }]))).toBe(false);
        expect(hasInlineMidiContent({ ...trackWith([]), drawnClips: [inlineMidi()] })).toBe(true);
    });

    it('detects overlap between a take label backing box and an inline-edited MIDI clip frame', () => {
        const label = { left: 53, right: 75, top: 47, bottom: 60 };
        const later = inlineMidi({ startBeat: 4, endBeat: 8 });
        const closed = inlineMidi({ isInlineEditing: false });
        const generating = inlineMidi({ generating: true });
        const audioClip = { ...clipOf('a', 0, 8), isInlineEditing: true };
        const shortTrack = trackWith([inlineMidi()], 6);
        const shortLabel = { left: 53, right: 75, top: 2, bottom: 5 };

        expect(inlineMidiUnderTakeLabel(trackWith([inlineMidi()]), label, 0, view)).toBe(true);
        expect(inlineMidiUnderTakeLabel(trackWith([later]), label, 0, view)).toBe(false);
        expect(inlineMidiUnderTakeLabel(trackWith([closed]), label, 0, view)).toBe(false);
        expect(inlineMidiUnderTakeLabel(trackWith([generating]), label, 0, view)).toBe(false);
        expect(inlineMidiUnderTakeLabel(trackWith([audioClip]), label, 0, view)).toBe(false);
        // Track height 6 leaves 2 px of content (< MIN_MIDI_CONTENT_HEIGHT = 4), so frame is not drawable.
        expect(inlineMidiUnderTakeLabel(shortTrack, shortLabel, 0, view)).toBe(false);
    });
});
