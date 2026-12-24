import { describe, expect, it } from 'vitest';

import { waveformGeometry } from '../clipAppearance';

describe('waveformGeometry', () => {
    // Rows at y 100. The area runs from 18 px under the clip's top to 3 px over its bottom.
    it.each([
        { trackHeight: 80, midY: 147, amplitude: 28 },
        { trackHeight: 40, midY: 127, amplitude: 8 },
        { trackHeight: 30, midY: 122, amplitude: 3 },
    ])('reaches the note area of a track row of $trackHeight', ({ trackHeight, midY, amplitude }) => {
        expect(waveformGeometry(100, trackHeight, 1)).toEqual({ midY, amplitude });
        expect(waveformGeometry(200, trackHeight * 2, 2)).toEqual({ midY: midY * 2, amplitude: amplitude * 2 });
    });

    it('fills the whole clip on a variation lane, too short to hold the name above it', () => {
        expect(waveformGeometry(100, 24, 1)).toEqual({ midY: 111.5, amplitude: 10.5 });
    });
});
