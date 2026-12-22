import { describe, expect, it } from 'vitest';

import { type ClipRenderModel } from '../../../models/TimelineRenderModel';

import { loopMarkerBeats } from './loopMarkerBeats';

function markerBeats(overrides: Partial<ClipRenderModel>): number[] {
    return loopMarkerBeats({
        id: 'clip',
        startBeat: 0,
        endBeat: 16,
        name: 'Clip',
        color: '#000',
        type: 'midi',
        muted: false,
        midiNotes: [],
        fadeInBeats: 0,
        fadeOutBeats: 0,
        loopEnabled: true,
        ...overrides,
    });
}

describe('loop markers', () => {
    it.each([
        { name: 'on its head', clip: { startBeat: 8, endBeat: 20, loopLength: 4 }, expected: [12, 16] },
        {
            name: 'start trimmed by part of a loop',
            clip: { startBeat: 9, endBeat: 17, loopLength: 4, loopOriginBeat: 8 },
            expected: [12, 16],
        },
        {
            name: 'start trimmed by whole loops',
            clip: { startBeat: 16, endBeat: 24, loopLength: 4, loopOriginBeat: 8 },
            expected: [20],
        },
        {
            name: 'start extended left of the anchor',
            clip: { startBeat: 6, endBeat: 16, loopLength: 4, loopOriginBeat: 8 },
            expected: [8, 12],
        },
        {
            name: 'loop longer than what is left of a trimmed clip',
            clip: { startBeat: 9, endBeat: 13, loopLength: 4, loopOriginBeat: 8 },
            expected: [12],
        },
        { name: 'loop as long as the clip', clip: { startBeat: 8, endBeat: 12, loopLength: 4 }, expected: [] },
    ])('mark each seam of a clip with its $name', ({ clip, expected }) => {
        expect(markerBeats(clip)).toEqual(expected);
        expect(markerBeats({ ...clip, type: 'audio' })).toEqual(expected);
    });
});
