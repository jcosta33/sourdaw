/**
 * The loop-seam law for one compensated clip playback (#7610): every part's
 * place, source entry, length, fades and pass scope.
 *
 * Fixtures sit at binary-exact seconds so each expectation is an equality, and
 * each wrapped onset lands where a wrong rule would not: a split that does not
 * wrap emits no part at the loop start, one that wraps on the entry pass too
 * scopes it `every-pass`, and one measuring the overshoot from the loop start
 * minus the delay lands it half a second early.
 */

import { describe, expect, it } from 'vitest';

import { type AudioGraphClipPlayback } from '../../../models/AudioGraphBackend';
import { splitPlaybackAtLoopSeam } from '../splitPlaybackAtLoopSeam';

const LOOP = { startSeconds: 4, endSeconds: 8 };
const DELAY = 0.5;
const MICRO = 0.005;

/** A playback already placed `DELAY` late, as the live programme places it. */
function delayedClip(
    originalStart: number,
    originalEnd: number,
    extra: Partial<AudioGraphClipPlayback> = {}
): AudioGraphClipPlayback {
    return {
        trackId: 'track-a',
        source: { sourceId: 'take' },
        startTime: originalStart + DELAY,
        sourceOffsetSeconds: 1,
        durationSeconds: originalEnd - originalStart,
        playbackRate: 2,
        gain: 1,
        fade: { fadeIn: {}, fadeOut: {}, microFadeSeconds: MICRO },
        ...extra,
    };
}

type PartShape = Readonly<{
    startTime: number;
    sourceOffsetSeconds: number;
    durationSeconds: number;
    passScope: AudioGraphClipPlayback['passScope'];
}>;

function shapes(playbacks: readonly AudioGraphClipPlayback[]): PartShape[] {
    return playbacks.map(({ startTime, sourceOffsetSeconds, durationSeconds, passScope }) => ({
        startTime,
        sourceOffsetSeconds,
        durationSeconds,
        passScope,
    }));
}

describe('splitPlaybackAtLoopSeam', () => {
    it('wraps the part the delay pushes past the loop end to the loop start, after a wrap only', () => {
        // Written 6 to 7.75, heard 6.5 to 8.25: the last quarter second would
        // sound past the seam, where the playhead never goes while looping.
        const parts = splitPlaybackAtLoopSeam({ playback: delayedClip(6, 7.75), delaySeconds: DELAY, loop: LOOP });

        expect(shapes(parts)).toEqual([
            { startTime: 6.5, sourceOffsetSeconds: 1, durationSeconds: 1.75, passScope: 'every-pass' },
            // 1.5 s into the playback at rate 2 is 3 source seconds further in.
            { startTime: 4, sourceOffsetSeconds: 4, durationSeconds: 0.25, passScope: 'after-wrap' },
        ]);
    });

    it('plays material from before the loop start that the delay carries in on the entry pass only', () => {
        // Written 3.75 to 5, heard 4.25 to 5.5: the quarter second written
        // before the loop lands inside it and belongs to the first pass alone.
        const parts = splitPlaybackAtLoopSeam({ playback: delayedClip(3.75, 5), delaySeconds: DELAY, loop: LOOP });

        expect(shapes(parts)).toEqual([
            { startTime: 4.25, sourceOffsetSeconds: 1, durationSeconds: 0.25, passScope: 'entry-pass' },
            { startTime: 4.5, sourceOffsetSeconds: 1.5, durationSeconds: 1, passScope: 'every-pass' },
        ]);
    });

    it('wraps only the loop material of a clip spanning the seam, and keeps the rest in place', () => {
        // Written 7 to 9: what was written before 8 wraps (8 to 8.5 heard),
        // what was written past 8 is never the loop's, so it does not.
        const parts = splitPlaybackAtLoopSeam({ playback: delayedClip(7, 9), delaySeconds: DELAY, loop: LOOP });

        expect(shapes(parts)).toEqual([
            { startTime: 7.5, sourceOffsetSeconds: 1, durationSeconds: 2, passScope: 'every-pass' },
            { startTime: 4, sourceOffsetSeconds: 2, durationSeconds: 0.5, passScope: 'after-wrap' },
        ]);
    });

    it('takes an overshoot of a whole loop or more modulo the loop length', () => {
        // A two-second loop under a 2.5 s delay: written 3 to 6, heard 5.5 to
        // 8.5. The loop's own material (written 4 to 6, heard 6.5 to 8.5)
        // overshoots by 0.5 to 2.5 s, which folds onto 4.5 to 6 and 4 to 4.5.
        const loop = { startSeconds: 4, endSeconds: 6 };
        const playback = { ...delayedClip(3, 6), startTime: 5.5 };
        const parts = splitPlaybackAtLoopSeam({ playback, delaySeconds: 2.5, loop });

        expect(shapes(parts)).toEqual([
            { startTime: 5.5, sourceOffsetSeconds: 1, durationSeconds: 1, passScope: 'entry-pass' },
            { startTime: 6.5, sourceOffsetSeconds: 3, durationSeconds: 2, passScope: 'every-pass' },
            { startTime: 4.5, sourceOffsetSeconds: 3, durationSeconds: 1.5, passScope: 'after-wrap' },
            { startTime: 4, sourceOffsetSeconds: 6, durationSeconds: 0.5, passScope: 'after-wrap' },
        ]);
    });

    it('leaves a playback untouched with no delay, no loop, or no reach into the seam', () => {
        const atSeam = delayedClip(7, 7.75);
        expect(splitPlaybackAtLoopSeam({ playback: atSeam, delaySeconds: 0, loop: LOOP })).toEqual([atSeam]);
        expect(splitPlaybackAtLoopSeam({ playback: atSeam, delaySeconds: DELAY, loop: null })).toEqual([atSeam]);

        const insideLoop = delayedClip(5, 6);
        expect(splitPlaybackAtLoopSeam({ playback: insideLoop, delaySeconds: DELAY, loop: LOOP })).toEqual([
            insideLoop,
        ]);
        const beforeLoop = delayedClip(1, 2);
        expect(splitPlaybackAtLoopSeam({ playback: beforeLoop, delaySeconds: DELAY, loop: LOOP })).toEqual([
            beforeLoop,
        ]);
    });

    it('keeps the clip fades on the parts that hold its edges, moved with a wrapped tail', () => {
        const playback = delayedClip(6, 7.75, {
            fade: { fadeIn: { reachesFullAt: 6.75 }, fadeOut: { beginsAt: 8.125 }, microFadeSeconds: MICRO },
        });
        const [inPlace, wrapped] = splitPlaybackAtLoopSeam({ playback, delaySeconds: DELAY, loop: LOOP });

        expect(inPlace?.fade).toEqual({
            fadeIn: { reachesFullAt: 6.75 },
            fadeOut: { beginsAt: 8.125 },
            microFadeSeconds: MICRO,
        });
        // The wrapped part's head continues the sound the seam cut, so it does
        // not fade in; its tail is the clip's own, four seconds earlier.
        expect(wrapped?.fade).toEqual({ fadeOut: { beginsAt: 4.125 }, microFadeSeconds: MICRO });
    });

    it('cuts the entry part and its continuation without a fade between them', () => {
        const [entry, rest] = splitPlaybackAtLoopSeam({
            playback: delayedClip(3.75, 5),
            delaySeconds: DELAY,
            loop: LOOP,
        });

        expect(entry?.fade).toEqual({ fadeIn: {}, microFadeSeconds: MICRO });
        expect(rest?.fade).toEqual({ fadeOut: {}, microFadeSeconds: MICRO });
    });
});
