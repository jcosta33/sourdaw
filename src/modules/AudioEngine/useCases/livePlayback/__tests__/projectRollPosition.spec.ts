/**
 * Where a native roll is aimed, given the time a session start cost (#3577).
 *
 * The law alone, with no engine behind it: the position the gesture asked for
 * plus the context time that has passed since, wrapped into the loop region
 * when the wait crossed its end.
 */

import { describe, expect, it } from 'vitest';

import { projectRollPosition } from '../projectRollPosition';

/** The region a loop gesture engaged, one second long from 2 to 3. */
const LOOP_REGION = { enabled: true, startSeconds: 2, endSeconds: 3 };

/** A rate on which every expected position below is a whole frame. */
const SAMPLE_RATE = 48000;

describe('projectRollPosition', () => {
    it('carries the position forward by the context time the start cost', () => {
        expect(
            projectRollPosition({
                positionSeconds: 2.5,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: null,
                loopEnabled: false,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(2.58, 9);
    });

    it('carries nothing forward when the clock has not advanced past the anchor', () => {
        // A suspended context's clock stands still, and a replaced one can read
        // behind the anchor. Either way no Web Audio material was rendered in
        // between, so rolling behind the gesture would repeat audio nobody
        // heard.
        expect(
            projectRollPosition({
                positionSeconds: 2.5,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 9.9,
                loopRegion: null,
                loopEnabled: false,
                sampleRate: SAMPLE_RATE,
            })
        ).toBe(2.5);
    });

    it('wraps a projection that crossed the loop end back into the region', () => {
        // Web Audio wrapped at the seam while the session was starting, so the
        // engine has to land where it did rather than a loop ahead of it.
        expect(
            projectRollPosition({
                positionSeconds: 2.95,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: LOOP_REGION,
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(2.03, 9);
    });

    it('wraps by the distance past the loop start when the start is not a whole number of loop lengths', () => {
        expect(
            projectRollPosition({
                positionSeconds: 2.95,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: { enabled: true, startSeconds: 2.1, endSeconds: 3 },
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(2.13, 9);
    });

    it('wraps a projection that lands on the loop end frame though its seconds fall a float step short', () => {
        // The engine loops on whole frames: a projection that rounds to the
        // loop end's frame is already back at the loop start, and an
        // unwrapped answer would roll the engine onto the seam a loop ahead.
        expect(
            projectRollPosition({
                positionSeconds: 2.95,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.05 - 1e-9,
                loopRegion: LOOP_REGION,
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBe(2);
    });

    it('returns the whole frame it lands on, never the sub-frame seconds of the projection', () => {
        expect(
            projectRollPosition({
                positionSeconds: 2.5,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10 + 0.4 / SAMPLE_RATE,
                loopRegion: null,
                loopEnabled: false,
                sampleRate: SAMPLE_RATE,
            })
        ).toBe(2.5);
    });

    it('advances linearly within the loop when the projection has not reached loop end', () => {
        // While playback is inside the loop but has not yet reached the seam,
        // it advances linearly without wrapping.
        expect(
            projectRollPosition({
                positionSeconds: 2.2,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: LOOP_REGION,
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(2.28, 9);
    });

    it('plays straight through from before the loop when the projection does not reach loop end', () => {
        // Starting before the loop region does not engage seam wrapping
        // until the loop end is actually crossed.
        expect(
            projectRollPosition({
                positionSeconds: 0.5,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: LOOP_REGION,
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(0.58, 9);
    });

    it('plays straight through from a position already past the loop end', () => {
        // The engine's own meaning of a locate past the loop end: a region
        // cannot pull in a playhead that never entered it.
        expect(
            projectRollPosition({
                positionSeconds: 3.5,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: LOOP_REGION,
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(3.58, 9);
    });

    it('plays straight through from a position that stands exactly on the loop end frame', () => {
        expect(
            projectRollPosition({
                positionSeconds: 3,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: LOOP_REGION,
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(3.08, 9);
    });

    it('plays straight through from a position that rounds to the loop end frame though its seconds fall short of the end', () => {
        // A transport position is taken to the nearest frame: this one, a
        // sub-frame under the end in seconds, already stands on the end frame.
        expect(
            projectRollPosition({
                positionSeconds: 3 + 0.1 / SAMPLE_RATE,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: { enabled: true, startSeconds: 2, endSeconds: 3 + 0.3 / SAMPLE_RATE },
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(3.08, 4);
    });

    it('never wraps at a region the engine answered it will not honour', () => {
        // The requested region is not the engine's answer about it, and a
        // region held without being honoured wraps nothing.
        expect(
            projectRollPosition({
                positionSeconds: 2.95,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: LOOP_REGION,
                loopEnabled: false,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(3.03, 9);
    });

    it('never wraps at a zero-length region a position before it crosses', () => {
        expect(
            projectRollPosition({
                positionSeconds: 1.95,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: { enabled: true, startSeconds: 2, endSeconds: 2 },
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(2.03, 9);
    });

    it('never wraps at a zero-length region', () => {
        expect(
            projectRollPosition({
                positionSeconds: 2.95,
                anchoredAtContextSeconds: 10,
                nowContextSeconds: 10.08,
                loopRegion: { enabled: true, startSeconds: 2, endSeconds: 2 },
                loopEnabled: true,
                sampleRate: SAMPLE_RATE,
            })
        ).toBeCloseTo(3.03, 9);
    });
});
