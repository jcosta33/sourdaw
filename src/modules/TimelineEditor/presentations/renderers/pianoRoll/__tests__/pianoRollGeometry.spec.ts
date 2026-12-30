import { describe, it, expect } from 'vitest';

import { hitTestPianoRollNotes } from '../pianoRollGeometry';

// 40px per beat and 16px rows, chromatic: pitch 60 is row 67, from y 1072 to 1088.
const edgeAt = (x: number, duration: number, y = 1080): string | null =>
    hitTestPianoRollNotes({
        x,
        y,
        beatWidth: 40,
        rowHeight: 16,
        scaleType: 'chromatic',
        scaleRoot: 0,
        isFolded: false,
        notes: [{ id: 'n1', pitch: 60, startBeat: 2, duration, velocity: 100 }],
        clipId: 'clip-1',
    })?.edge ?? null;

describe('hitTestPianoRollNotes', () => {
    it.each([
        ['just before the note', 79.5, null],
        ['on its first pixel', 80, 'left'],
        ['at the end of the left grip', 89, 'left'],
        ['just inside the body', 89.5, 'body'],
        ['just before the right grip', 150.5, 'body'],
        ['at the start of the right grip', 151, 'right'],
        ['on its last pixel', 160, 'right'],
        ['just after the note', 160.5, null],
    ])('takes the whole time span of a note, with 8px grips: %s', (_name, x, edge) => {
        expect(edgeAt(x, 2)).toBe(edge);
    });

    it('takes the whole row the note is on', () => {
        expect([edgeAt(120, 2, 1072), edgeAt(120, 2, 1088)]).toEqual(['body', 'body']);
        expect([edgeAt(120, 2, 1071.5), edgeAt(120, 2, 1088.5)]).toEqual([null, null]);
    });

    it('keeps a note shorter than 4px takeable over 4px from 1px in', () => {
        expect(edgeAt(85, 0.05)).toBe('right');
        expect(edgeAt(85.5, 0.05)).toBeNull();
    });
});
