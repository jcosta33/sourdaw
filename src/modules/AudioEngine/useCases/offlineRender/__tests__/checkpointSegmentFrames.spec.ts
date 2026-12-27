import { describe, expect, it } from 'vitest';

import { checkpointSegmentFrames } from '../checkpointSegmentFrames';

describe('checkpointSegmentFrames', () => {
    it.each([
        [48_000, 1, 48_000],
        [44_100, 1, 44_160],
        [96_000, 1, 96_000],
        [44_100, 0.5, 22_016],
        [8_000, 0.001, 128],
    ])('rounds a %d Hz segment of %f s to %d frames', (sampleRate, seconds, frames) => {
        expect(checkpointSegmentFrames(sampleRate, seconds)).toBe(frames);
    });

    it('defaults to the render segment of one second', () => {
        expect(checkpointSegmentFrames(44_100)).toBe(44_160);
    });
});
