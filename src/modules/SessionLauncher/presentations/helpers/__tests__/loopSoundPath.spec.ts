import { describe, expect, it } from 'vitest';

import { buildLoopSoundPath, LOOP_SOUND_LINES } from '../loopSoundPath';

describe('buildLoopSoundPath', () => {
    it('runs one line per peak clockwise from the top, longer the louder the peak', () => {
        // Four peaks put the lines at twelve, three, six and nine o’clock.
        const path = buildLoopSoundPath([1, 0.5, 0.25, 0]);

        expect(path).toBe(
            'M27.00 13.00L27.00 3.50' +
                'M41.00 27.00L46.50 27.00' +
                'M27.00 41.00L27.00 44.50' +
                'M13.00 27.00L11.02 27.00'
        );
    });

    it('keeps a line that is over full level inside the same radius as a full one', () => {
        expect(buildLoopSoundPath([4])).toBe(buildLoopSoundPath([1]));
    });

    it('draws silence at the floor level, so the ring never vanishes', () => {
        expect(buildLoopSoundPath([0])).toBe(buildLoopSoundPath([0.06]));
    });

    it('draws 72 lines for the 72 bins a disc asks for', () => {
        const path = buildLoopSoundPath(new Float32Array(LOOP_SOUND_LINES));

        expect(path.match(/M/g)).toHaveLength(72);
    });
});
