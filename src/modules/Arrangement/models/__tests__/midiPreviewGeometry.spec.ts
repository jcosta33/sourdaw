import { describe, expect, it } from 'vitest';

import { forEachMidiNoteRect, resolveMidiPitchWindow } from '../InlineMidiGeometry';
import { forEachMidiPreviewShape } from '../MidiPreviewGeometry';
import { type ClipRenderModel, type MiniNoteRenderModel } from '../TimelineRenderModel';

/** 25 device px a beat, and a note area from 19 to 75. */
const PIXELS_PER_BEAT = 25;
const AREA_TOP = 19;
const AREA_HEIGHT = 56;
const AREA_FOOT = AREA_TOP + AREA_HEIGHT;

type Shape = { x: number; y: number; width: number; height: number; strength: number };

const note = (index: number, startBeat: number, extra: Partial<MiniNoteRenderModel> = {}): MiniNoteRenderModel => ({
    id: `n${index}`,
    pitch: 42,
    velocity: 127,
    startBeat,
    duration: 0.01,
    ...extra,
});

const every = (spacingPx: number, count: number, velocities: readonly number[] = [127]): MiniNoteRenderModel[] =>
    Array.from({ length: count }, (_unused, index) =>
        note(index, (index * spacingPx) / PIXELS_PER_BEAT, { velocity: velocities[index % velocities.length]! })
    );

function draw(
    midiNotes: MiniNoteRenderModel[],
    options: {
        drum?: boolean;
        x?: number;
        beats?: number;
        loopLength?: number;
        visibleBeats?: { from: number; to: number };
        pixelsPerBeat?: number;
        midiOffsetBeats?: number;
        origin?: number;
        start?: number;
    } = {}
): Shape[] {
    const {
        drum = true,
        x = 0,
        beats = 8,
        loopLength,
        visibleBeats,
        pixelsPerBeat = PIXELS_PER_BEAT,
        midiOffsetBeats,
        origin,
        start = 0,
    } = options;
    const clip: ClipRenderModel = {
        id: 'clip',
        startBeat: start,
        endBeat: start + beats,
        name: '',
        type: 'midi',
        color: '#000',
        muted: false,
        midiNotes,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        drumNotes: drum,
        loopEnabled: loopLength !== undefined,
        loopLength,
        loopOriginBeat: origin,
        midiOffsetBeats,
    };
    const frame = { x, width: beats * pixelsPerBeat, contentTop: AREA_TOP, contentHeight: AREA_HEIGHT };
    const window = resolveMidiPitchWindow(midiNotes, false, AREA_HEIGHT);
    const shapes: Shape[] = [];
    forEachMidiPreviewShape(clip, { frame, window }, { visibleBeats }, (shape) => {
        shapes.push(structuredClone(shape));
    });
    return shapes.sort((first, second) => first.x - second.x || first.y - second.y);
}

/** Device px between each bar and the next. */
const gaps = (shapes: Shape[]) =>
    shapes.slice(1).map((shape, index) => shape.x - shapes[index]!.x - shapes[index]!.width);

/** The height and strength of every filled column, by column. */
function columnsOf(shapes: Shape[]): Map<number, [height: number, strength: number]> {
    const columns = new Map<number, [number, number]>();
    for (const { x, width, height, strength } of shapes) {
        for (let column = x; column < x + width; column++) {
            columns.set(column, [height, strength]);
        }
    }
    return columns;
}

describe('closed-clip note preview', () => {
    it('draws hits 3.57 px apart as bars of their own heights, a pixel or more between them', () => {
        const shapes = draw(every(3.57, 50, [127, 64, 90]));

        expect(shapes).toHaveLength(50);
        expect(shapes.slice(0, 3).map((shape) => [shape.height, shape.y])).toEqual([
            [56, 19],
            [28, 47],
            [40, 35],
        ]);
        expect(shapes.every((shape) => shape.strength === 1)).toBe(true);
        expect(Math.min(...gaps(shapes))).toBeGreaterThanOrEqual(1);
    });

    it.each([-0.3, -12.7, -100.49, 33.25])('keeps one pattern with the clip at %d px', (x) => {
        const notes = every(3.57, 50, [127, 64, 90]);
        const fromClipLeft = (shapes: Shape[]) =>
            shapes.map((shape) => ({ ...shape, x: shape.x - Math.ceil(x - 0.5) }));

        expect(fromClipLeft(draw(notes, { x }))).toEqual(draw(notes));
    });

    it('merges hits 1.78 px apart into columns as tall as the loudest hit in each', () => {
        const shapes = draw(every(1.78, 40, [127, 64]));

        const merged = shapes.filter((shape) => shape.strength === 0.74);
        const columns = columnsOf(merged);
        const starts = Array.from({ length: 40 }, (_unused, index) => Math.round(index * 1.78));
        // Each hit holds the columns up to the next one's.
        for (let column = 0; column <= starts[39]!; column++) {
            const hit = starts.findLastIndex((start) => start <= column);
            expect(columns.get(column), `column ${column}`).toEqual([hit % 2 === 0 ? 56 : 28, 0.74]);
        }
        // No rectangle overlaps another, and the run is all one strength, its last hit included.
        expect(merged.reduce((sum, shape) => sum + shape.width, 0)).toBe(columns.size);
        expect(merged).toHaveLength(shapes.length);
    });

    it('keeps hits exactly 2 px apart as separate bars', () => {
        const shapes = draw(every(2, 20));

        expect(shapes.map((shape) => [shape.x, shape.width, shape.strength])).toEqual(
            Array.from({ length: 20 }, (_unused, index) => [2 * index, 1, 1])
        );
    });

    /** Two pitches 4 px apart each, the second 1 px after the first. */
    const interleaved = Array.from({ length: 20 }, (_unused, index) =>
        note(index, (Math.floor(index / 2) * 4 + (index % 2)) / PIXELS_PER_BEAT, { pitch: index % 2 === 0 ? 36 : 42 })
    );

    it('lets two drum pitches compete for the one row every drum hit stands on', () => {
        const shapes = draw(interleaved);

        expect(shapes.map((shape) => [shape.x, shape.width, shape.strength])).toEqual(
            Array.from({ length: 10 }, (_unused, index) => [4 * index, 2, 0.74])
        );
    });

    it('lets two melodic pitches keep their own rows', () => {
        const shapes = draw(interleaved, { drum: false });

        expect(shapes).toHaveLength(20);
        expect(shapes.every((shape) => shape.strength === 1)).toBe(true);
    });

    it('keeps a melodic note held over shorter ones at its length', () => {
        const held = note(99, 0, { velocity: 64, duration: 2 });

        const shapes = draw([held, ...every(5, 8).slice(1)], { drum: false });

        expect(shapes[0]).toMatchObject({ x: 0, width: 50, strength: 1 });
        expect(shapes.filter((shape) => shape.width < 50)).toHaveLength(7);
    });

    it('cuts a drum hit held over later ones at the next of them', () => {
        const held = note(99, 0, { velocity: 64, duration: 2 });

        const shapes = draw([held, ...every(5, 8).slice(1)]);

        expect(shapes).toHaveLength(8);
        expect(shapes[0]).toMatchObject({ x: 0, width: 4, height: 28, strength: 1 });
        expect(Math.min(...gaps(shapes))).toBeGreaterThanOrEqual(1);
    });

    it('shows every softer hat after a kick held for a beat', () => {
        const kick = note(0, 0, { pitch: 36, duration: 1 });
        const hats = [0.25, 0.5, 0.75].map((startBeat, index) =>
            note(index + 1, startBeat, { velocity: 64, duration: 0.25 })
        );

        const shapes = draw([kick, ...hats]);

        expect(shapes.map((shape) => [shape.x, shape.height])).toEqual([
            [0, 56],
            [6, 28],
            [13, 28],
            [19, 28],
        ]);
        expect(Math.min(...gaps(shapes))).toBeGreaterThanOrEqual(1);
    });

    it('draws drum hits held for a beat as ticks a sixteenth long', () => {
        const kicks = Array.from({ length: 8 }, (_unused, beat) => note(beat, beat, { pitch: 36, duration: 1 }));

        const shapes = draw(kicks);

        expect(shapes.map((shape) => [shape.x, shape.width])).toEqual(
            Array.from({ length: 8 }, (_unused, beat) => [25 * beat, 6])
        );
    });

    it('draws the loudest of the drum hits at one moment, however long the softer one is held', () => {
        const shapes = draw([note(0, 0, { velocity: 127 }), note(1, 0, { velocity: 32, duration: 4 })]);

        expect(shapes).toEqual([{ x: 0, y: 19, width: expect.any(Number), height: 56, strength: 1 }]);
        expect(shapes[0]!.width).toBeLessThanOrEqual(6);
    });

    describe('across a loop seam', () => {
        // One beat of 25 px: the second hit is a pixel before the next pass's first.
        const notes = [note(0, 0), note(1, 24 / PIXELS_PER_BEAT)];

        it('merges the last hit of a pass with the first of the next', () => {
            const shapes = draw(notes, { loopLength: 1 });

            expect(shapes.filter((shape) => shape.strength === 0.74).map((shape) => [shape.x, shape.width])).toEqual(
                Array.from({ length: 7 }, (_unused, pass) => [25 * pass + 24, 2])
            );
        });

        it('draws the passes in view as it draws them among all the passes', () => {
            const inView = (shapes: Shape[]) => shapes.filter((shape) => shape.x >= 75 && shape.x < 125);

            expect(inView(draw(notes, { loopLength: 1, visibleBeats: { from: 3, to: 5 } }))).toEqual(
                inView(draw(notes, { loopLength: 1 }))
            );
        });
    });

    it('draws a loop with more than two hits to the pixel as one flat shape', () => {
        const notes = Array.from({ length: 4 }, (_unused, index) =>
            note(index, index * 0.01, { velocity: index === 2 ? 127 : 32 })
        );

        const shapes = draw(notes, { loopLength: 0.04 });

        expect(shapes).toEqual([{ x: 0, y: 19, width: 200, height: 56, strength: 0.74 }]);
    });

    it('sounds a hit stored past the loop on no pass', () => {
        const notes = [note(0, 0, { duration: 1 }), note(1, 10.5, { duration: 1 })];

        const shapes = draw(notes, { beats: 16, loopLength: 1, pixelsPerBeat: 3.9 });

        expect(shapes.map((shape) => [shape.x, shape.strength])).toEqual(
            [0, 4, 8, 12, 16, 20, 23, 27, 31, 35, 39, 43, 47, 51, 55, 59].map((x) => [x, 1])
        );
    });

    it('draws a loop trimmed by whole passes as it draws the same hits untrimmed', () => {
        // The first hit is stored eight loops before the offset, and still sounds on every pass.
        const trimmed = draw([note(0, 0), note(1, 8.5)], {
            beats: 16,
            loopLength: 1,
            midiOffsetBeats: 8,
            pixelsPerBeat: 3.5,
        });

        expect(trimmed).toEqual(draw([note(0, 0), note(1, 0.5)], { beats: 16, loopLength: 1, pixelsPerBeat: 3.5 }));
    });

    /** 4096 beats of an eighth-beat loop at 2 px a beat, seen through a 1600 px view. */
    const longLoop = { beats: 4096, loopLength: 0.125, pixelsPerBeat: 2, visibleBeats: { from: 0, to: 800 } };
    const endOf = (shapes: Shape[]) => Math.max(...shapes.map((shape) => shape.x + shape.width));

    it.each([
        ['starting far into the clip', 100.0625],
        ['past the end of the clip', 100_000.0625],
    ])('draws a dense loop to the end of the view with a hit %s', (_case, late) => {
        const shapes = draw([note(0, 0), note(1, late)], longLoop);

        expect(endOf(shapes)).toBeGreaterThanOrEqual(1600);
    });

    it('draws a dense row of 2000 notes as one shape rather than walk every pass of them', () => {
        // The softer hits start the first pass and the louder ones later passes, which a walk would show.
        const notes = Array.from({ length: 2000 }, (_unused, index) =>
            note(index, index * 0.01, { velocity: index < 25 ? 32 : 127 })
        );

        const shapes = draw(notes, { beats: 64, loopLength: 0.25 });

        expect(shapes).toHaveLength(1);
    });

    it('keeps one look as a loop near the walking budget scrolls', () => {
        // Softer hits start the first pass and louder ones the second; the view holds 512 passes.
        const notes = [0, 0.125, 0.0625, 0.1875].flatMap((start, index) => [
            note(index, start, { velocity: 20, duration: 1 / 16 }),
            note(index + 4, start + 0.75, { duration: 1 / 16 }),
        ]);
        const heightsFrom = (scrollX: number) => {
            const visibleBeats = { from: scrollX / 6, to: (scrollX + 1536) / 6 };
            const shapes = draw(notes, { beats: 8192, loopLength: 0.5, pixelsPerBeat: 6, visibleBeats });
            const inView = shapes.filter((shape) => shape.x + shape.width > scrollX && shape.x < scrollX + 1536);
            return [...new Set(inView.map((shape) => shape.height))].sort((first, second) => first - second);
        };

        // The last view starts before the clip does.
        const looks = [1536, 1537, 1538, -768].map(heightsFrom);

        expect(looks[0]).toHaveLength(2);
        expect(looks).toEqual(Array.from({ length: 4 }, () => looks[0]));
    });

    it('sounds a hit stored before the offset on every pass', () => {
        const loop = 1 / 3;
        const length = 8 * loop;
        const notes = [note(0, length - 7 * loop - 0.25, { duration: 0.25 })];

        const shapes = draw(notes, { beats: length, loopLength: loop, midiOffsetBeats: length, pixelsPerBeat: 16 });

        expect(shapes.map((shape) => shape.x)).toEqual([1, 7, 12, 17, 23, 28, 33, 39]);
    });

    it('draws to the end of a view that holds more passes than a walk covers, however long the hit', () => {
        const notes = [note(0, -0.00754, { duration: 0.25 })];

        const shapes = draw(notes, {
            beats: 1024,
            loopLength: 1 / 16,
            midiOffsetBeats: -0.03125,
            pixelsPerBeat: 16,
            visibleBeats: { from: 0, to: 480 },
        });

        expect(Math.max(...shapes.map((shape) => shape.x + shape.width))).toBeGreaterThanOrEqual(480 * 16);
    });

    it('ends a solid loop where its longest-sounding hit ends, not where its latest hit does', () => {
        // The clip holds more passes than a walk covers, so the row is one shape.
        const notes = [note(0, 0, { duration: 0.25 }), note(1, 0.01)];

        const shapes = draw(notes, { beats: 1025, loopLength: 0.25, pixelsPerBeat: 200 });

        expect(Math.max(...shapes.map((shape) => shape.x + shape.width))).toBe(1025 * 200);
    });

    it('draws no more for a long looped clip than the view holds', () => {
        // A walked hit reads its velocity for its height, so the reads count the walk.
        let walkedHits = 0;
        const notes = every(3, 8, [127, 64]).map((hit) => ({
            ...hit,
            get velocity() {
                walkedHits++;
                return hit.velocity;
            },
        }));

        const shapes = draw(notes, { beats: 4096, loopLength: 1, visibleBeats: { from: 2000, to: 2016 } });

        // Twenty-two of the 4096 passes are walked for the sixteen beats in view, eight hits each.
        expect(walkedHits).toBeLessThanOrEqual(22 * 8);
        expect(shapes.filter((shape) => shape.x >= 2000 * 25 && shape.x < 2016 * 25).length).toBeGreaterThan(0);
        expect(shapes.length).toBeLessThanOrEqual(22 * 8);
        expect(shapes.every((shape) => shape.y + shape.height === AREA_FOOT)).toBe(true);

        // A view past the 4096 passes one walk covers is walked from where it stands.
        const far = draw(notes, { beats: 8192, loopLength: 1, visibleBeats: { from: 6000, to: 6016 } });
        expect(far.filter((shape) => shape.x >= 6000 * 25 && shape.x < 6016 * 25).length).toBeGreaterThan(0);
    });

    it('emits nothing beyond the pixels in view, long notes and merged runs included', () => {
        const notes = [
            note(0, 0, { duration: 64 }),
            ...every(1.5, 600).map((hit) => ({ ...hit, id: `m${hit.id}`, pitch: 46 })),
        ];

        const shapes = draw(notes, { drum: false, beats: 64, visibleBeats: { from: 8, to: 16 } });

        // One pixel of slack each side of the view's 200 to 400.
        expect(Math.min(...shapes.map((shape) => shape.x))).toBe(199);
        expect(Math.max(...shapes.map((shape) => shape.x + shape.width))).toBe(401);
    });

    /** The part of each shape a view paints: its beats and a pixel either side. */
    const cutTo = (shapes: Shape[], from: number, to: number): Shape[] =>
        shapes.flatMap((shape) => {
            const left = Math.max(shape.x, from * PIXELS_PER_BEAT - 1);
            const right = Math.min(shape.x + shape.width, to * PIXELS_PER_BEAT + 1);
            return right > left ? [{ ...shape, x: left, width: right - left }] : [];
        });

    it('draws a note that started long before the view and reaches into it', () => {
        const notes = [note(0, 0, { duration: 8 }), note(1, 5)];

        const inView = draw(notes, { drum: false, beats: 16, visibleBeats: { from: 6, to: 8 } });

        expect(inView).toEqual([expect.objectContaining({ x: 149, width: 51 })]);
        expect(inView).toEqual(cutTo(draw(notes, { drum: false, beats: 16 }), 6, 8));
    });

    it('gives the last hit in view the width its neighbour past the view leaves it', () => {
        const notes = [note(0, 3.91), note(1, 4.01)];

        const inView = draw(notes, { visibleBeats: { from: 0, to: 4 } });

        expect(inView.length).toBeGreaterThan(0);
        expect(inView).toEqual(cutTo(draw(notes), 0, 4));
    });

    it('draws the same notes under another duration, loop length and offset as a fresh copy of them', () => {
        const notes = every(3.57, 24, [127, 64]);
        const changes = [
            { beats: 16, loopLength: 4 },
            { beats: 4, loopLength: 4 },
            { beats: 16, loopLength: 2 },
            { beats: 16, loopLength: 2, midiOffsetBeats: 0.5 },
            { beats: 16 },
        ];

        for (const options of changes) {
            const fresh = draw(structuredClone(notes), options);

            expect(draw(notes, options), JSON.stringify(options)).toEqual(fresh);
        }
    });

    describe('a looped clip, note for note as it plays', () => {
        /** Wide enough that no two hits below merge. */
        const ZOOM = 100;
        /** Rows inside the first four beats and past them, each at its own place in a four-beat loop. */
        const source = [
            note(0, 0.5, { pitch: 40 }),
            note(1, 1.5, { pitch: 44 }),
            note(2, 3.25, { pitch: 40 }),
            note(8, 4.375, { pitch: 44 }),
            note(3, 5.125, { pitch: 42 }),
            note(9, 6.625, { pitch: 40 }),
        ];
        const longerThanTheLoop = note(4, 0.75, { pitch: 46, duration: 6 });
        const crossingThePassEnd = note(5, 3.5, { pitch: 48, duration: 1 });
        const ofNoLength = [note(6, 0, { pitch: 50, duration: 0 }), note(7, 2, { pitch: 50, duration: 0 })];

        const loopedClip = (changes: Partial<ClipRenderModel>): ClipRenderModel => ({
            id: 'clip',
            startBeat: 8,
            endBeat: 16,
            name: '',
            type: 'midi',
            color: '#000',
            muted: false,
            midiNotes: source,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            loopEnabled: true,
            loopLength: 4,
            ...changes,
        });

        const CASES: ReadonlyArray<[string, Partial<ClipRenderModel>]> = [
            ['no anchor', {}],
            ['an anchor a beat after the start', { loopOriginBeat: 9, midiOffsetBeats: 3 }],
            ['an anchor a beat before the start', { loopOriginBeat: 7, midiOffsetBeats: 1 }],
            ['an anchor a whole loop before the start', { loopOriginBeat: 4, midiOffsetBeats: 4 }],
            ['an offset of 3 beats of 4', { midiOffsetBeats: 3 }],
            ['an offset of 3 beats of 4 on its anchor', { loopOriginBeat: 5, midiOffsetBeats: 3 }],
            ['a start trimmed into the loop', { startBeat: 9, loopOriginBeat: 8, midiOffsetBeats: 1 }],
            ['a note longer than the loop', { midiNotes: [...source, longerThanTheLoop] }],
            [
                'a note crossing the pass end',
                { midiNotes: [...source, crossingThePassEnd], loopOriginBeat: 5, midiOffsetBeats: 3 },
            ],
            ['notes of no length', { midiNotes: [...source, ...ofNoLength] }],
            ['no loop length', { endBeat: 12, loopLength: undefined, midiNotes: [...source, crossingThePassEnd] }],
            [
                'no loop length, on an anchor',
                { endBeat: 12, loopLength: undefined, loopOriginBeat: 5, midiOffsetBeats: 3 },
            ],
            ['a loop as long as the clip', { endBeat: 12, midiNotes: [...source, crossingThePassEnd] }],
            ['a loop longer than the clip', { endBeat: 11, midiNotes: [...source, crossingThePassEnd] }],
            [
                'a triplet loop',
                { endBeat: 12, loopLength: 4 / 3, midiNotes: [note(0, 0.25), note(1, 1, { pitch: 46 })] },
            ],
        ];

        /** A bar's left pixel and row, for the preview and for the note rectangles of the same clip. */
        function barsAndRects(clip: ClipRenderModel, visibleBeats?: { from: number; to: number }) {
            const frame = {
                x: 0,
                width: (clip.endBeat - clip.startBeat) * ZOOM,
                contentTop: AREA_TOP,
                contentHeight: AREA_HEIGHT,
            };
            const window = resolveMidiPitchWindow(clip.midiNotes, false, AREA_HEIGHT);
            const bars: Array<[x: number, y: number]> = [];
            forEachMidiPreviewShape(clip, { frame, window }, { visibleBeats }, ({ x, y }) => {
                bars.push([x, y]);
            });
            const rects: Array<[x: number, y: number]> = [];
            forEachMidiNoteRect(clip, frame, window, { inline: false }, (_note, { x, y }) => {
                rects.push([Math.floor(x + 0.5 + 1e-6), Math.ceil(y - 0.5 - 1e-6)]);
            });
            const inOrder = (first: [number, number], second: [number, number]) =>
                first[0] - second[0] || first[1] - second[1];
            return { bars: bars.sort(inOrder), rects: rects.sort(inOrder) };
        }

        it.each(CASES)('starts a bar at every note rectangle, with %s', (_case, changes) => {
            const { bars, rects } = barsAndRects(loopedClip(changes));

            expect(rects.length).toBeGreaterThan(0);
            expect(bars).toEqual(rects);
        });

        it.each(CASES)('shows the same bars through part of the clip, with %s', (_case, changes) => {
            const clip = loopedClip(changes);
            const visibleBeats = { from: clip.startBeat + 1.3, to: clip.startBeat + 2.9 };
            const inView = ([x]: [number, number]) => x >= 130 && x < 290;

            const { bars, rects } = barsAndRects(clip, visibleBeats);

            expect(bars.filter(inView)).toEqual(rects.filter(inView));
        });

        it.each(CASES)('stands a drum tick at every note rectangle, with %s', (_case, changes) => {
            const clip = loopedClip({ ...changes, drumNotes: true });

            const { bars, rects } = barsAndRects(clip);

            expect(bars.map(([x]) => x)).toEqual([...new Set(rects.map(([x]) => x))]);
        });
    });

    it.each([
        ['a looped clip on its anchor', { loopLength: 4, origin: -1, midiOffsetBeats: 1 }],
        ['a clip without a loop', {}],
    ])('keeps the sorted notes of %s while it is moved', (_case, clip: { origin?: number }) => {
        let startReads = 0;
        const notes = every(12, 8).map((hit) => ({
            ...hit,
            get startBeat() {
                startReads += 1;
                return hit.startBeat;
            },
        }));
        const before = draw(notes, clip);
        expect(startReads).toBeGreaterThan(0);
        startReads = 0;

        const origin = clip.origin === undefined ? undefined : clip.origin + 16;
        const after = draw(notes, { ...clip, start: 16, origin });

        expect(after).toEqual(before);
        expect(startReads).toBe(0);
    });

    it.each([
        { changed: 'loop anchor', before: { beats: 8, loopLength: 4 }, after: { beats: 8, loopLength: 4, origin: -1 } },
        { changed: 'duration', before: { beats: 2 }, after: { beats: 8 } },
        { changed: 'loop length', before: { beats: 16, loopLength: 2 }, after: { beats: 16, loopLength: 4 } },
        { changed: 'drum setting', before: { drum: true }, after: { drum: false } },
    ])('draws notes afresh when only the $changed changes', ({ before, after }) => {
        // Two pitches in turn, up to 3.4 beats in.
        const notes = every(3.57, 24).map((hit, index) => ({ ...hit, duration: 1, pitch: index % 2 === 0 ? 36 : 42 }));
        const fresh = draw(structuredClone(notes), after);

        draw(notes, before);

        expect(draw(notes, after)).toEqual(fresh);
    });
});
