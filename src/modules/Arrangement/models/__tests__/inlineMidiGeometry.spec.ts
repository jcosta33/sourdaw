import { describe, expect, it } from 'vitest';

import {
    findInlineMidiNoteAt,
    forEachMidiNoteRect,
    isMidiFrameDrawable,
    resolveInlineMidiPointer,
    resolveInlineNoteBeat,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
    type InlineMidiFrame,
    type InlineMidiGeometryClip,
    type InlineMidiTimingClip,
} from '../InlineMidiGeometry';

type Note = InlineMidiGeometryClip['midiNotes'][number];

const note = (id: string, pitch: number, startBeat: number, duration: number): Note => ({
    id,
    pitch,
    startBeat,
    duration,
});

const PIXELS_PER_BEAT = 50;

const frameFor = (clip: InlineMidiGeometryClip, contentTop = 2, contentHeight = 76): InlineMidiFrame => ({
    x: clip.startBeat * PIXELS_PER_BEAT,
    width: (clip.endBeat - clip.startBeat) * PIXELS_PER_BEAT,
    contentTop,
    contentHeight,
});

// Starts at beat 8, plays from one beat into its notes, and loops every three
// beats inside an eight-beat clip: the case the clip-at-zero specs could not see.
const offsetLoopedClip = (): InlineMidiGeometryClip => ({
    startBeat: 8,
    endBeat: 16,
    midiOffsetBeats: 1,
    loopEnabled: true,
    loopLength: 3,
    midiNotes: [note('high', 64, 1.5, 1), note('low', 55, 2.5, 0.5)],
});

const collectRects = (clip: InlineMidiGeometryClip, frame: InlineMidiFrame) => {
    const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
    const rects: Array<{ id: string; pitch: number; x: number; y: number; width: number; height: number }> = [];
    forEachMidiNoteRect(clip, frame, window, { inline: true }, (visited, { x, y, width, height }) => {
        rects.push({ id: visited.id, pitch: visited.pitch, x, y, width, height });
    });
    return rects;
};

describe('resolveMidiPitchWindow', () => {
    it('shows the octave from middle C for an empty inline clip', () => {
        const window = resolveMidiPitchWindow([], true, 76);

        expect(window).toMatchObject({ minPitch: 60, maxPitch: 71, pitchRange: 11 });
        expect(window.rowHeight).toBeCloseTo(76 / 12);
    });

    it('gives an empty clip the window a single middle C note gives', () => {
        expect(resolveMidiPitchWindow([], true, 76)).toEqual(resolveMidiPitchWindow([note('c', 60, 0, 1)], true, 76));
    });

    it('spans whole octaves from C that hold the lowest and the highest note', () => {
        const window = resolveMidiPitchWindow([note('a', 62, 0, 1), note('b', 75, 1, 1)], true, 76);

        expect(window).toMatchObject({ minPitch: 60, maxPitch: 83, pitchRange: 23 });
    });

    it('keeps a note on the top pitch of its octave inside that octave', () => {
        expect(resolveMidiPitchWindow([note('b', 71, 0, 1)], true, 76)).toMatchObject({ minPitch: 60, maxPitch: 71 });
        expect(resolveMidiPitchWindow([note('c', 72, 0, 1)], true, 76)).toMatchObject({ minPitch: 72, maxPitch: 83 });
    });

    it('stops the top octave at MIDI pitch 127', () => {
        const window = resolveMidiPitchWindow([note('a', 125, 0, 1)], true, 80);

        expect(window).toMatchObject({ minPitch: 120, maxPitch: 127, pitchRange: 7 });
        expect(window.rowHeight).toBe(10);
    });

    it('does not move the rows when a note is added inside the span', () => {
        const before = resolveMidiPitchWindow([note('a', 62, 0, 1), note('b', 75, 1, 1)], true, 76);
        const after = resolveMidiPitchWindow([note('a', 62, 0, 1), note('b', 75, 1, 1), note('c', 66, 2, 1)], true, 76);

        expect(after).toEqual(before);
    });

    it('uses the raw extent when not inline', () => {
        const window = resolveMidiPitchWindow([note('a', 60, 0, 1), note('b', 64, 1, 1)], false, 40);

        expect(window).toMatchObject({ minPitch: 60, maxPitch: 64, pitchRange: 4 });
    });
});

describe('the narrowest note bar', () => {
    it.each([
        { inline: false, pixelScale: 1, width: 1.5 },
        { inline: false, pixelScale: 2, width: 3 },
        { inline: true, pixelScale: 1, width: 2 },
    ])('is $width px when inline is $inline at $pixelScale device px to one', ({ inline, pixelScale, width }) => {
        const clip = { startBeat: 0, endBeat: 1000, midiNotes: [note('short', 60, 0, 0.001)] };
        const frame = resolveMidiClipFrame(inline, 0, 100 * pixelScale, 0, 80 * pixelScale, pixelScale);
        const pitches = resolveMidiPitchWindow(clip.midiNotes, inline, frame.contentHeight);
        const widths: number[] = [];

        forEachMidiNoteRect(clip, frame, pitches, { inline, pixelScale }, (_note, { width: barWidth }) => {
            widths.push(barWidth);
        });

        expect(widths).toEqual([width]);
    });
});

describe('resolveMidiClipFrame', () => {
    // A row of 80 at y 100: the clip spans 101 to 178 in CSS px, the inline note area 102 to 178.
    it.each([1, 2])('stops a closed preview 3 px above the clip bottom at %d device px to one', (scale) => {
        const frame = resolveMidiClipFrame(false, 0, 100, 100 * scale, 80 * scale, scale);

        expect(frame.contentTop).toBe(119 * scale);
        expect(frame.contentTop + frame.contentHeight).toBe(174 * scale);
    });

    it.each([1, 2])('leaves the inline area on the clip padding at %d device px to one', (scale) => {
        const frame = resolveMidiClipFrame(true, 0, 100, 100 * scale, 80 * scale, scale);

        expect(frame.contentTop).toBe(102 * scale);
        expect(frame.contentTop + frame.contentHeight).toBe(178 * scale);
    });

    // A variation lane of 24 gives up the room under the name too, up to where the name's line ends.
    it.each([
        { trackHeight: 23, top: 17, height: 3, drawable: false },
        { trackHeight: 24, top: 17, height: 4, drawable: true },
        { trackHeight: 26, top: 19, height: 4, drawable: true },
        { trackHeight: 29, top: 19, height: 4, drawable: true },
    ])('gives up the clearance first on a row of $trackHeight', ({ trackHeight, top, height, drawable }) => {
        const frame = resolveMidiClipFrame(false, 0, 100, 0, trackHeight);

        expect(frame.contentTop).toBe(top);
        expect(frame.contentHeight).toBe(height);
        expect(isMidiFrameDrawable(frame)).toBe(drawable);
    });

    // Scales where insets in device px do not add back to whole numbers.
    const displayScales = [0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.6, 1.75, 1.8, 2, 2.2, 2.4, 2.5, 3];

    it.each([
        { trackHeight: 23, drawable: false },
        { trackHeight: 23.99, drawable: false },
        { trackHeight: 24, drawable: true },
        { trackHeight: 25, drawable: true },
        { trackHeight: 26, drawable: true },
    ])('decides the same for a row of $trackHeight at every display scale', ({ trackHeight, drawable }) => {
        const drawableAt = displayScales.filter((scale) => {
            const frame = resolveMidiClipFrame(false, 0, 100, 0, trackHeight * scale, scale);
            return isMidiFrameDrawable(frame, scale);
        });

        expect(drawableAt).toEqual(drawable ? displayScales : []);
    });
});

describe('resolveInlineNoteBeat', () => {
    const timing = (overrides: Partial<InlineMidiTimingClip> = {}): InlineMidiTimingClip => ({
        startBeat: 8.25,
        endBeat: 16.25,
        ...overrides,
    });

    it('measures from the clip start', () => {
        expect(resolveInlineNoteBeat(timing(), 9)).toBeCloseTo(0.75);
    });

    it('adds the content offset', () => {
        expect(resolveInlineNoteBeat(timing({ midiOffsetBeats: 0.25 }), 9)).toBeCloseTo(1);
    });

    it('folds a later loop pass back onto the source', () => {
        const clip = timing({ midiOffsetBeats: 1, loopEnabled: true, loopLength: 3 });

        // 12.75 is 4.5 beats into the clip, 1.5 into its second pass.
        expect(resolveInlineNoteBeat(clip, 12.75)).toBeCloseTo(2.5);
    });

    it('reads a loop boundary that division error leaves just short of it as the next pass start', () => {
        const clip = timing({ loopEnabled: true, loopLength: 0.1 });

        expect(0.3 % 0.1).toBeGreaterThan(0.09);
        expect(resolveInlineNoteBeat({ ...clip, startBeat: 0 }, 0.3)).toBeCloseTo(0);
    });

    it('reads a beat before the clip start as the clip start', () => {
        expect(resolveInlineNoteBeat(timing({ midiOffsetBeats: 0.5 }), 7)).toBeCloseTo(0.5);
    });
});

describe('inline MIDI geometry law', () => {
    it('draws a note at its clip-relative position, offset and loop repeats included', () => {
        const clip = offsetLoopedClip();
        const rects = collectRects(clip, frameFor(clip)).filter((rect) => rect.id === 'high');

        // relStart = startBeat - midiOffset + k * loopLength = 0.5, 3.5, 6.5 beats from the clip start.
        expect(rects.map((rect) => rect.x)).toEqual([
            (8 + 0.5) * PIXELS_PER_BEAT,
            (8 + 3.5) * PIXELS_PER_BEAT,
            (8 + 6.5) * PIXELS_PER_BEAT,
        ]);
    });

    it('agrees with its inverse: the centre of every drawn rectangle maps back to that note', () => {
        const clip = offsetLoopedClip();
        const frame = frameFor(clip);
        const rects = collectRects(clip, frame);
        expect(rects).toHaveLength(6);

        for (const rect of rects) {
            const source = clip.midiNotes.find((candidate) => candidate.id === rect.id)!;
            const pointer = resolveInlineMidiPointer(clip, frame, rect.x + rect.width / 2, rect.y + rect.height / 2);

            expect(pointer?.pitch).toBe(source.pitch);
            expect(pointer?.noteBeat).toBeGreaterThanOrEqual(source.startBeat);
            expect(pointer?.noteBeat).toBeLessThan(source.startBeat + source.duration);
            expect(findInlineMidiNoteAt(clip, frame, rect.x + rect.width / 2, rect.y + rect.height / 2)?.noteId).toBe(
                rect.id
            );
        }
    });

    it('hits a note anywhere in its row band, including the strip the bar leaves under itself', () => {
        const clip: InlineMidiGeometryClip = { startBeat: 0, endBeat: 4, midiNotes: [note('a', 64, 0, 2)] };
        const frame = frameFor(clip);
        const bar = collectRects(clip, frame)[0]!;
        const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);

        // The bar is one pixel shorter than its row; its bottom edge and the strip below it are both in the row.
        expect(bar.height).toBeCloseTo(window.rowHeight - 1);
        const inStrip = bar.y + bar.height + 0.5;
        expect(findInlineMidiNoteAt(clip, frame, 25, inStrip)?.noteId).toBe('a');
        expect(resolveInlineMidiPointer(clip, frame, 25, inStrip)?.pitch).toBe(64);
        // One row below belongs to the pitch below.
        expect(findInlineMidiNoteAt(clip, frame, 25, bar.y + window.rowHeight + 0.5)).toBeNull();
    });

    it('still hits notes when the rows are thinner than the bar inset', () => {
        const clip: InlineMidiGeometryClip = {
            startBeat: 0,
            endBeat: 4,
            midiNotes: [note('low', 24, 0, 2), note('high', 84, 2, 2)],
        };
        const frame = frameFor(clip);
        const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
        const rowCentre = (pitch: number) => frame.contentTop + window.rowHeight * (window.maxPitch - pitch + 0.5);

        // 24..95 is six octaves in 76px: rows barely over a pixel, bars collapsed to nothing.
        expect(window.rowHeight).toBeLessThan(1.1);
        expect(findInlineMidiNoteAt(clip, frame, 25, rowCentre(24))?.noteId).toBe('low');
        expect(findInlineMidiNoteAt(clip, frame, 175, rowCentre(84))?.noteId).toBe('high');
    });

    describe('a long clip on a short loop', () => {
        // 128 beats on a 1-beat loop: 128 passes, more than a fixed pass count may draw.
        const longLoopClip = (): InlineMidiGeometryClip => ({
            startBeat: 8,
            endBeat: 136,
            loopEnabled: true,
            loopLength: 1,
            midiNotes: [note('a', 60, 0, 0.5)],
        });

        it('draws and hits the note in a repeat beyond the hundredth', () => {
            const clip = longLoopClip();
            const frame = frameFor(clip);

            // Pass 120 puts the note at clip beat 120..120.5, arrangement beat 128..128.5, in the bottom row.
            const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
            const bottomRowY = frame.contentTop + window.rowHeight * 11.5;

            expect(findInlineMidiNoteAt(clip, frame, 128.25 * PIXELS_PER_BEAT, bottomRowY)?.noteId).toBe('a');
            expect(resolveInlineMidiPointer(clip, frame, 128.25 * PIXELS_PER_BEAT, bottomRowY)?.noteBeat).toBeCloseTo(
                0.25
            );
        });

        it('draws every repeat of the clip when no view bounds it', () => {
            const clip = longLoopClip();
            const frame = frameFor(clip);
            const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
            let drawn = 0;
            forEachMidiNoteRect(clip, frame, window, { inline: true }, () => {
                drawn++;
            });

            expect(drawn).toBe(128);
        });

        it('draws only the repeats in view when the view bounds the pass', () => {
            const clip = longLoopClip();
            const frame = frameFor(clip);
            const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
            const starts: number[] = [];
            forEachMidiNoteRect(
                clip,
                frame,
                window,
                { inline: true, visibleBeats: { from: 128, to: 131 } },
                (_n, { x }) => {
                    starts.push(x / PIXELS_PER_BEAT);
                }
            );

            // The repeat starting exactly on the view's right edge touches the view, so it is drawn.
            expect(starts).toEqual([128, 129, 130, 131]);
        });
    });

    describe('a looped clip, queried exactly on a bar edge', () => {
        // 16 beats at 40 px/beat on a 4-beat loop; a one-beat note at the start of every pass.
        const loopedClip = (duration: number): InlineMidiGeometryClip => ({
            startBeat: 0,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            midiNotes: [note('a', 60, 0, duration)],
        });
        const frame: InlineMidiFrame = { x: 0, width: 640, contentTop: 2, contentHeight: 76 };
        const bottomRowY = frame.contentTop + (76 / 12) * 11.5;

        it.each([
            ['the start of pass 0', 0],
            ['the end of pass 0', 40],
            ['the start of pass 1', 160],
            ['the end of pass 1', 200],
            ['the start of the last pass', 480],
            ['the end of the last pass', 520],
        ])('hits the note at %s', (_label, x) => {
            expect(findInlineMidiNoteAt(loopedClip(1), frame, x, bottomRowY)?.noteId).toBe('a');
        });

        it('misses just past the end of a bar', () => {
            expect(findInlineMidiNoteAt(loopedClip(1), frame, 200.5, bottomRowY)).toBeNull();
        });

        it('hits the widened part of a note shorter than the minimum bar width, in pass 0 and a later pass', () => {
            // 0.01 beat is 0.4px, drawn 2px wide (0.05 beat).
            const clip = loopedClip(0.01);

            expect(findInlineMidiNoteAt(clip, frame, 1.6, bottomRowY)?.noteId).toBe('a');
            expect(findInlineMidiNoteAt(clip, frame, 161.6, bottomRowY)?.noteId).toBe('a');
            expect(findInlineMidiNoteAt(clip, frame, 481.6, bottomRowY)?.noteId).toBe('a');
        });

        it('draws a repeat whose widened bar reaches into the view edge', () => {
            const clip = loopedClip(0.01);
            const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
            const starts: number[] = [];

            // The view starts inside pass 1's widened bar (4..4.05 beat), past its 0.01-beat duration.
            forEachMidiNoteRect(
                clip,
                frame,
                window,
                { inline: true, visibleBeats: { from: 4.04, to: 4.5 } },
                (_n, { x }) => {
                    starts.push(x / 40);
                }
            );

            expect(starts).toEqual([4]);
        });
    });

    it('does not find a note at the position its absolute beat would give', () => {
        const clip = offsetLoopedClip();
        const frame = frameFor(clip);
        const highRect = collectRects(clip, frame).find((rect) => rect.id === 'high')!;
        const absoluteX = 1.5 * PIXELS_PER_BEAT + 10;

        expect(findInlineMidiNoteAt(clip, frame, absoluteX, highRect.y + highRect.height / 2)).toBeNull();
    });

    it('folds a pointer in a later loop repeat back into the first pass of the source', () => {
        const clip = offsetLoopedClip();
        const frame = frameFor(clip);

        // 4.5 beats into the clip is 1.5 beats into the second 3-beat pass; add the 1-beat offset.
        const pointer = resolveInlineMidiPointer(clip, frame, frame.x + 4.5 * PIXELS_PER_BEAT, 40);

        expect(pointer?.noteBeat).toBeCloseTo(2.5);
    });

    it('adds the content offset without folding when the clip does not loop', () => {
        const clip: InlineMidiGeometryClip = { ...offsetLoopedClip(), loopEnabled: false };
        const frame = frameFor(clip);

        const pointer = resolveInlineMidiPointer(clip, frame, frame.x + 4.5 * PIXELS_PER_BEAT, 40);

        expect(pointer?.noteBeat).toBeCloseTo(5.5);
    });

    it('reads the pitch row under the pointer from the same window the notes are drawn in', () => {
        const clip: InlineMidiGeometryClip = {
            startBeat: 0,
            endBeat: 4,
            midiNotes: [note('mid', 60, 0, 1)],
        };
        const frame = frameFor(clip);
        const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);

        // Top row is maxPitch (71); each row is rowHeight tall.
        const topRow = resolveInlineMidiPointer(clip, frame, 100, frame.contentTop + window.rowHeight * 0.5);
        const thirdRow = resolveInlineMidiPointer(clip, frame, 100, frame.contentTop + window.rowHeight * 2.5);
        const bottomRow = resolveInlineMidiPointer(clip, frame, 100, frame.contentTop + frame.contentHeight - 0.5);

        expect(topRow?.pitch).toBe(71);
        expect(thirdRow?.pitch).toBe(69);
        expect(bottomRow?.pitch).toBe(60);
    });

    it('gives an empty inline clip rows to hit', () => {
        const clip: InlineMidiGeometryClip = { startBeat: 0, endBeat: 4, midiNotes: [] };
        const frame = frameFor(clip);

        const pointer = resolveInlineMidiPointer(clip, frame, 100, frame.contentTop + frame.contentHeight / 2);

        // Row 6 of the 71..60 window.
        expect(pointer?.pitch).toBe(65);
    });

    it('reports no pitch outside the pitch rows', () => {
        const clip: InlineMidiGeometryClip = { startBeat: 0, endBeat: 4, midiNotes: [note('a', 60, 0, 1)] };
        const frame = frameFor(clip);

        expect(resolveInlineMidiPointer(clip, frame, 100, 1)?.pitch).toBeNull();
        expect(
            resolveInlineMidiPointer(clip, frame, 100, frame.contentTop + frame.contentHeight + 1)?.pitch
        ).toBeNull();
    });

    it('reports the arrangement beat under the pointer beside the source beat', () => {
        const clip = offsetLoopedClip();
        const frame = frameFor(clip);

        const pointer = resolveInlineMidiPointer(clip, frame, frame.x + 4.5 * PIXELS_PER_BEAT, 40);

        expect(pointer?.pointerBeat).toBeCloseTo(12.5);
    });

    it('yields nothing for a note area too short to be drawn', () => {
        const clip: InlineMidiGeometryClip = { startBeat: 0, endBeat: 4, midiNotes: [note('a', 60, 0, 1)] };

        expect(resolveInlineMidiPointer(clip, frameFor(clip, 2, 3), 100, 3)).toBeNull();
    });
});

describe('a clip looping on a triplet grid', () => {
    it('draws each repeat once and none for a rounding pass', () => {
        const mismatches: Array<{ startSteps: number; loopSteps: number; loops: number; drawn: number }> = [];
        for (let startSteps = 0; startSteps < 60; startSteps++) {
            for (let loopSteps = 1; loopSteps <= 6; loopSteps++) {
                for (let loops = 2; loops <= 12; loops++) {
                    const clip: InlineMidiGeometryClip = {
                        startBeat: startSteps / 3,
                        endBeat: (startSteps + loops * loopSteps) / 3,
                        loopEnabled: true,
                        loopLength: loopSteps / 3,
                        midiNotes: [note('a', 60, 0, 0.1)],
                    };
                    const drawn = collectRects(clip, frameFor(clip)).length;
                    if (drawn !== loops) {
                        mismatches.push({ startSteps, loopSteps, loops, drawn });
                    }
                }
            }
        }
        expect(mismatches).toEqual([]);
    });
});

describe('anchored slipped looped MIDI geometry (#9136)', () => {
    it('draws, hit-tests, and inverts slipped clips in exact agreement with playback', () => {
        const cases = [
            {
                name: 'slip -1 (origin 5, offset 3)',
                clip: {
                    startBeat: 8,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 5,
                    midiOffsetBeats: 3,
                    midiNotes: [
                        note('n0', 60, 0, 0.25),
                        note('n1', 61, 1, 0.25),
                        note('n2', 62, 2, 0.25),
                        note('n3', 63, 3, 0.25),
                        note('outside', 72, 4.5, 0.25),
                    ],
                } satisfies InlineMidiGeometryClip,
                expected: [
                    ['n3', 8],
                    ['n0', 9],
                    ['n1', 10],
                    ['n2', 11],
                    ['n3', 12],
                    ['n0', 13],
                    ['n1', 14],
                    ['n2', 15],
                ] as const,
            },
            {
                name: 'slip +1 (origin 7, offset 1)',
                clip: {
                    startBeat: 8,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 7,
                    midiOffsetBeats: 1,
                    midiNotes: [
                        note('n0', 60, 0, 0.25),
                        note('n1', 61, 1, 0.25),
                        note('n2', 62, 2, 0.25),
                        note('n3', 63, 3, 0.25),
                        note('outside', 72, 4.5, 0.25),
                    ],
                } satisfies InlineMidiGeometryClip,
                expected: [
                    ['n1', 8],
                    ['n2', 9],
                    ['n3', 10],
                    ['n0', 11],
                    ['n1', 12],
                    ['n2', 13],
                    ['n3', 14],
                    ['n0', 15],
                ] as const,
            },
        ];

        for (const { clip, expected } of cases) {
            const frame = frameFor(clip);
            const rects = collectRects(clip, frame)
                .map((rect) => [rect.id, rect.x / PIXELS_PER_BEAT] as const)
                .sort((a, b) => a[1] - b[1]);
            expect(rects).toEqual(expected);
            expect(rects.some(([id]) => id === 'outside')).toBe(false);

            for (const rect of collectRects(clip, frame)) {
                const source = clip.midiNotes.find((candidate) => candidate.id === rect.id)!;
                const pointer = resolveInlineMidiPointer(
                    clip,
                    frame,
                    rect.x + rect.width / 2,
                    rect.y + rect.height / 2
                );
                expect(pointer?.pitch).toBe(source.pitch);
                expect(pointer?.noteBeat).toBeGreaterThanOrEqual(source.startBeat);
                expect(pointer?.noteBeat).toBeLessThan(source.startBeat + source.duration);
                expect(
                    findInlineMidiNoteAt(clip, frame, rect.x + rect.width / 2, rect.y + rect.height / 2)?.noteId
                ).toBe(rect.id);
            }
        }
    });

    it('draws a sustained note crossing the loop seam as seamless segments matching playback', () => {
        const clip: InlineMidiGeometryClip = {
            startBeat: 8,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 5,
            midiOffsetBeats: 3,
            midiNotes: [note('sustain', 60, 3.5, 1)],
        };
        const rects = collectRects(clip, frameFor(clip))
            .map((rect) => ({ start: rect.x / PIXELS_PER_BEAT, width: rect.width / PIXELS_PER_BEAT }))
            .sort((a, b) => a.start - b.start);
        expect(rects).toEqual([
            { start: 8.5, width: 0.5 },
            { start: 9, width: 0.5 },
            { start: 12.5, width: 0.5 },
            { start: 13, width: 0.5 },
        ]);
    });

    it('wraps notes drawn on an unanchored looped clip with a positive offset', () => {
        const clip: InlineMidiGeometryClip = {
            startBeat: 8,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 3,
            midiNotes: [
                note('n0', 60, 0, 0.25),
                note('n1', 61, 1, 0.25),
                note('n2', 62, 2, 0.25),
                note('n3', 63, 3, 0.25),
            ],
        };
        const rects = collectRects(clip, frameFor(clip))
            .map((rect) => [rect.id, rect.x / PIXELS_PER_BEAT] as const)
            .sort((a, b) => a[1] - b[1]);
        expect(rects).toEqual([
            ['n3', 8],
            ['n0', 9],
            ['n1', 10],
            ['n2', 11],
        ]);
        expect(resolveInlineNoteBeat(clip, 9)).toBeCloseTo(0);
    });

    it('keeps unanchored resolveInlineNoteBeat in the offset octave when offset >= loopLength', () => {
        const clip: InlineMidiGeometryClip = {
            startBeat: 8,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 4,
            midiNotes: [
                note('n0', 60, 4, 0.25),
                note('n1', 61, 5, 0.25),
                note('n2', 62, 6, 0.25),
                note('n3', 63, 7, 0.25),
            ],
        };
        expect(resolveInlineNoteBeat(clip, 8)).toBeCloseTo(4);
        expect(resolveInlineNoteBeat(clip, 9)).toBeCloseTo(5);
        expect(resolveInlineNoteBeat(clip, 10)).toBeCloseTo(6);
        const frame = frameFor(clip);
        expect(resolveInlineMidiPointer(clip, frame, frame.x + PIXELS_PER_BEAT, 40)?.noteBeat).toBeCloseTo(5);
        const negativeOffset: InlineMidiTimingClip = { ...clip, midiOffsetBeats: -1 };
        expect(resolveInlineNoteBeat(negativeOffset, 8)).toBeCloseTo(-1);
    });

    it('keeps triplet loop passes visible when visibleBeats sits on a rounding seam', () => {
        const loopLength = 1 / 3;
        const clip: InlineMidiGeometryClip = {
            startBeat: 0,
            endBeat: 3,
            loopEnabled: true,
            loopLength,
            loopOriginBeat: 0,
            midiNotes: [note('t', 60, 0, 0.1)],
        };
        const frame = frameFor(clip);
        const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
        const starts: number[] = [];
        forEachMidiNoteRect(
            clip,
            frame,
            window,
            { inline: true, visibleBeats: { from: 7 * loopLength, to: 8 * loopLength } },
            (_note, { x }) => {
                starts.push(x / PIXELS_PER_BEAT);
            }
        );
        expect(starts.some((start) => Math.abs(start - 7 * loopLength) < 1e-9)).toBe(true);
    });

    it('draws zero-duration looped notes including at clip.startBeat and respects pixelScale', () => {
        const clip: InlineMidiGeometryClip = {
            startBeat: 8,
            endBeat: 16,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 5,
            midiOffsetBeats: 3,
            midiNotes: [note('z', 60, 3, 0)],
        };
        const frame = frameFor(clip);
        const window = resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
        const rects: Array<{ start: number; width: number }> = [];
        forEachMidiNoteRect(clip, frame, window, { inline: true, pixelScale: 2 }, (_note, { x, width }) => {
            rects.push({ start: x / PIXELS_PER_BEAT, width });
        });
        expect(rects).toEqual([
            { start: 8, width: 4 },
            { start: 12, width: 4 },
        ]);
    });

    it('matches committed and anchored drag-preview rendering for a left-trimmed looped MIDI clip (#9343)', () => {
        const rawNotes = [
            note('n0', 60, 0, 0.25),
            note('n4', 62, 4, 0.25),
            note('n4eps', 64, 4.0001, 0.25),
            note('n4half', 65, 4.5, 0.25),
            note('n8', 67, 8, 0.25),
        ];
        const cases: Array<{ clip: InlineMidiGeometryClip; sustain: InlineMidiGeometryClip }> = [
            {
                clip: {
                    startBeat: 9,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 0,
                    midiOffsetBeats: 1,
                    midiNotes: rawNotes.map((entry) => ({ ...entry, startBeat: entry.startBeat - 8 })),
                },
                sustain: {
                    startBeat: 9,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 0,
                    midiOffsetBeats: 1,
                    midiNotes: [note('sustain', 60, -8, 1.5)],
                },
            },
            {
                clip: {
                    startBeat: 9,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 0,
                    midiOffsetBeats: 9,
                    midiNotes: rawNotes,
                },
                sustain: {
                    startBeat: 9,
                    endBeat: 16,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 0,
                    midiOffsetBeats: 9,
                    midiNotes: [note('sustain', 60, 0, 1.5)],
                },
            },
        ];

        for (const { clip, sustain } of cases) {
            const frame = frameFor(clip);
            const rects = collectRects(clip, frame);
            expect(rects.map((rect) => [rect.id, rect.x / PIXELS_PER_BEAT])).toEqual([['n0', 12]]);

            const [rect] = rects;
            const source = clip.midiNotes.find((candidate) => candidate.id === rect!.id)!;
            const cx = rect!.x + rect!.width / 2;
            const cy = rect!.y + rect!.height / 2;
            expect(findInlineMidiNoteAt(clip, frame, cx, cy)?.noteId).toBe('n0');
            const pointer = resolveInlineMidiPointer(clip, frame, cx, cy);
            expect(pointer?.pitch).toBe(source.pitch);
            expect(pointer?.noteBeat).toBeGreaterThanOrEqual(source.startBeat);
            expect(pointer?.noteBeat).toBeLessThan(source.startBeat + source.duration);

            const sustainRects = collectRects(sustain, frameFor(sustain))
                .map((entry) => ({ start: entry.x / PIXELS_PER_BEAT, width: entry.width / PIXELS_PER_BEAT }))
                .sort((a, b) => a.start - b.start);
            expect(sustainRects).toEqual([
                { start: 9, width: 0.5 },
                { start: 12, width: 1.5 },
            ]);
        }
    });
});
