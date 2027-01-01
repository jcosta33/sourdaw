import { describe, expect, it } from 'vitest';

import { formatLoopLength } from '../loopStationProgress';

describe('formatLoopLength', () => {
    it.each([
        { lengthBeats: 4, beatsPerBar: 4, text: '1 bar' },
        { lengthBeats: 16, beatsPerBar: 4, text: '4 bars' },
        { lengthBeats: 9, beatsPerBar: 4, text: '9 beats' },
        { lengthBeats: 1, beatsPerBar: 4, text: '1 beat' },
        { lengthBeats: 6, beatsPerBar: 3, text: '2 bars' },
        { lengthBeats: 7.333333, beatsPerBar: 4, text: '7.3 beats' },
        { lengthBeats: 4.05, beatsPerBar: 4, text: '4.1 beats' },
        { lengthBeats: 7.9999999, beatsPerBar: 4, text: '2 bars' },
        { lengthBeats: 7.96, beatsPerBar: 4, text: '2 bars' },
        { lengthBeats: 1.25, beatsPerBar: 1.25, text: '1 bar' },
        { lengthBeats: 0.04, beatsPerBar: 4, text: '< 0.1 beats' },
        { lengthBeats: 0.01, beatsPerBar: 4, text: '< 0.1 beats' },
        { lengthBeats: 0.049, beatsPerBar: 4, text: '< 0.1 beats' },
        { lengthBeats: 0.05, beatsPerBar: 4, text: '0.1 beats' },
        { lengthBeats: 12, beatsPerBar: 3, text: '4 bars' },
        { lengthBeats: 12, beatsPerBar: 4, text: '3 bars' },
        { lengthBeats: 13, beatsPerBar: null, text: '13 beats' },
        { lengthBeats: 8, beatsPerBar: null, text: '8 beats' },
        { lengthBeats: 1, beatsPerBar: null, text: '1 beat' },
        { lengthBeats: 10, beatsPerBar: 2.5, text: '4 bars' },
        { lengthBeats: 8, beatsPerBar: 0, text: '8 beats' },
        { lengthBeats: 8, beatsPerBar: -1, text: '8 beats' },
        { lengthBeats: 8, beatsPerBar: Number.NaN, text: '8 beats' },
        { lengthBeats: 8, beatsPerBar: Number.POSITIVE_INFINITY, text: '8 beats' },
        { lengthBeats: 0, beatsPerBar: 4, text: '' },
    ])('words $lengthBeats beats at $beatsPerBar to the bar as "$text"', ({ lengthBeats, beatsPerBar, text }) => {
        expect(formatLoopLength(lengthBeats, beatsPerBar)).toBe(text);
    });
});
