import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { hasAddedNoteOutsideRanges } from '../hasAddedNoteOutsideRanges';

const addNoteAt = (startBeat: number): AppAction => ({
    type: 'addNotes',
    payload: { clipId: 'clip-verse', notes: [{ pitch: 60, startBeat, duration: 1, velocity: 100 }] },
});

const RANGES = [{ startBeat: 0, endBeat: 4 }];

describe('hasAddedNoteOutsideRanges', () => {
    it.each([
        { second: 'outside the ranges', startBeat: 8, outside: true },
        { second: 'inside the ranges', startBeat: 2, outside: false },
    ])('answers $outside while the note of the second action is $second', ({ startBeat, outside }) => {
        expect(hasAddedNoteOutsideRanges([addNoteAt(1), addNoteAt(startBeat)], RANGES)).toBe(outside);
    });
});
