import { describe, expect, it } from 'vitest';

import {
    findInlineMidiNoteAt,
    forEachMidiNoteRect,
    resolveInlineNoteBeat,
    resolveMidiPitchWindow,
    type InlineMidiFrame,
    type InlineMidiGeometryClip,
} from '../InlineMidiGeometry';

const PIXELS_PER_BEAT = 40;

const note = (id: string, pitch: number, startBeat: number) => ({ id, pitch, startBeat, duration: 0.25 });

const frameFor = (clip: InlineMidiGeometryClip): InlineMidiFrame => ({
    x: clip.startBeat * PIXELS_PER_BEAT,
    width: (clip.endBeat - clip.startBeat) * PIXELS_PER_BEAT,
    contentTop: 0,
    contentHeight: 120,
});

/** Each note's drawn beats, measured from the clip start. */
function drawnBeats(clip: InlineMidiGeometryClip, visibleBeats?: { from: number; to: number }) {
    const frame = frameFor(clip);
    const beats: Record<string, number[]> = {};
    forEachMidiNoteRect(
        clip,
        frame,
        resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight),
        { inline: true, visibleBeats },
        (visited, x) => {
            const earlier = beats[visited.id] ?? [];
            beats[visited.id] = [...earlier, (x - frame.x) / PIXELS_PER_BEAT];
        }
    );
    return beats;
}

// A four-beat loop written from beat 8, its start trimmed or extended since.
const loop = { loopEnabled: true, loopLength: 4, loopOriginBeat: 8 };

const trimmedByPartOfALoop: InlineMidiGeometryClip = {
    ...loop,
    startBeat: 9,
    endBeat: 16.5,
    midiOffsetBeats: 1,
    midiNotes: [note('first', 60, 0), note('third', 62, 2), note('outside', 64, 4.5)],
};

const trimmedByWholeLoops: InlineMidiGeometryClip = {
    ...loop,
    startBeat: 16,
    endBeat: 24,
    midiOffsetBeats: 8,
    midiNotes: [note('first', 60, 0), note('third', 62, 2), note('outside', 64, 4.5)],
};

const extendedLeftOfTheAnchor: InlineMidiGeometryClip = {
    ...loop,
    startBeat: 6,
    endBeat: 16,
    midiOffsetBeats: 2,
    midiNotes: [note('first', 60, 4), note('third', 62, 6), note('outside', 64, 2)],
};

describe('a looped clip drawn on the grid its loop plays', () => {
    it.each([
        {
            name: 'start trimmed by part of a loop',
            clip: trimmedByPartOfALoop,
            expected: { first: [3, 7], third: [1, 5] },
        },
        {
            name: 'start trimmed by whole loops',
            clip: trimmedByWholeLoops,
            expected: { first: [0, 4], third: [2, 6] },
        },
        {
            name: 'start extended left of the anchor',
            clip: extendedLeftOfTheAnchor,
            expected: { first: [2, 6], third: [0, 4, 8] },
        },
    ])('draws the audible notes of a clip with its $name', ({ clip, expected }) => {
        expect(drawnBeats(clip)).toEqual(expected);
        expect(drawnBeats(clip, { from: clip.startBeat, to: clip.endBeat })).toEqual(expected);
    });

    it('draws the last pass when only it is in view', () => {
        expect(drawnBeats(trimmedByPartOfALoop, { from: 16, to: 16.5 })).toEqual({ first: [7] });
    });

    it('hits a note where the last pass draws it', () => {
        const frame = frameFor(trimmedByPartOfALoop);

        const hit = findInlineMidiNoteAt(trimmedByPartOfALoop, frame, frame.x + 7.1 * PIXELS_PER_BEAT, 115);

        expect(hit?.noteId).toBe('first');
    });

    it.each([
        { name: 'trimmed by part of a loop', clip: trimmedByPartOfALoop },
        { name: 'trimmed by whole loops', clip: trimmedByWholeLoops },
        { name: 'extended left of the anchor', clip: extendedLeftOfTheAnchor },
    ])('draws a note added to a clip $name under the pointer', ({ clip }) => {
        for (let intoClip = 0.5; intoClip < clip.endBeat - clip.startBeat; intoClip += 1) {
            const startBeat = resolveInlineNoteBeat(clip, clip.startBeat + intoClip);

            const drawn = drawnBeats({ ...clip, midiNotes: [note('added', 60, startBeat)] });

            expect(drawn.added).toContain(intoClip);
        }
    });
});
