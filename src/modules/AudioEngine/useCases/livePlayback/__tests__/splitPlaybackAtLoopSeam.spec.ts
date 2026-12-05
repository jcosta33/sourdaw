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

import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

import { type AudioGraphClipPlayback } from '../../../models/AudioGraphBackend';
import { splitPlaybackAtLoopSeam, type SplitPlaybackAtLoopSeamInput } from '../splitPlaybackAtLoopSeam';

const LOOP = { startSeconds: 4, endSeconds: 8 };
const DELAY = 0.5;
const MICRO = 0.005;
const SAMPLE_RATE = 48_000;

function split(input: Omit<SplitPlaybackAtLoopSeamInput, 'sampleRate'>): AudioGraphClipPlayback[] {
    return splitPlaybackAtLoopSeam({ ...input, sampleRate: SAMPLE_RATE });
}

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
        const parts = split({ playback: delayedClip(6, 7.75), delaySeconds: DELAY, loop: LOOP });

        expect(shapes(parts)).toEqual([
            { startTime: 6.5, sourceOffsetSeconds: 1, durationSeconds: 1.75, passScope: 'every-pass' },
            // 1.5 s into the playback at rate 2 is 3 source seconds further in.
            { startTime: 4, sourceOffsetSeconds: 4, durationSeconds: 0.25, passScope: 'after-wrap' },
        ]);
    });

    it('plays material from before the loop start that the delay carries in on the entry pass only', () => {
        // Written 3.75 to 5, heard 4.25 to 5.5: the quarter second written
        // before the loop lands inside it and belongs to the first pass alone.
        const parts = split({ playback: delayedClip(3.75, 5), delaySeconds: DELAY, loop: LOOP });

        expect(shapes(parts)).toEqual([
            { startTime: 4.25, sourceOffsetSeconds: 1, durationSeconds: 0.25, passScope: 'entry-pass' },
            { startTime: 4.5, sourceOffsetSeconds: 1.5, durationSeconds: 1, passScope: 'every-pass' },
        ]);
    });

    it('wraps only the loop material of a clip spanning the seam, and keeps the rest in place', () => {
        // Written 7 to 9: what was written before 8 wraps (8 to 8.5 heard),
        // what was written past 8 is never the loop's, so it does not.
        const parts = split({ playback: delayedClip(7, 9), delaySeconds: DELAY, loop: LOOP });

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
        const parts = split({ playback, delaySeconds: 2.5, loop });

        expect(shapes(parts)).toEqual([
            { startTime: 5.5, sourceOffsetSeconds: 1, durationSeconds: 1, passScope: 'entry-pass' },
            { startTime: 6.5, sourceOffsetSeconds: 3, durationSeconds: 2, passScope: 'every-pass' },
            { startTime: 4.5, sourceOffsetSeconds: 3, durationSeconds: 1.5, passScope: 'after-wrap' },
            { startTime: 4, sourceOffsetSeconds: 6, durationSeconds: 0.5, passScope: 'after-wrap' },
        ]);
    });

    it('leaves a playback untouched with no delay, no loop, or no reach into the seam', () => {
        const atSeam = delayedClip(7, 7.75);
        expect(split({ playback: atSeam, delaySeconds: 0, loop: LOOP })).toEqual([atSeam]);
        expect(split({ playback: atSeam, delaySeconds: DELAY, loop: null })).toEqual([atSeam]);

        const insideLoop = delayedClip(5, 6);
        expect(split({ playback: insideLoop, delaySeconds: DELAY, loop: LOOP })).toEqual([insideLoop]);
        const beforeLoop = delayedClip(1, 2);
        expect(split({ playback: beforeLoop, delaySeconds: DELAY, loop: LOOP })).toEqual([beforeLoop]);
    });

    it('keeps the clip fades on the parts that hold its edges, moved with a wrapped tail', () => {
        const playback = delayedClip(6, 7.75, {
            fade: { fadeIn: { reachesFullAt: 6.75 }, fadeOut: { beginsAt: 8.125 }, microFadeSeconds: MICRO },
        });
        const [inPlace, wrapped] = split({ playback, delaySeconds: DELAY, loop: LOOP });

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
        const [entry, rest] = split({
            playback: delayedClip(3.75, 5),
            delaySeconds: DELAY,
            loop: LOOP,
        });

        expect(entry?.fade).toEqual({ fadeIn: {}, microFadeSeconds: MICRO });
        expect(rest?.fade).toEqual({ fadeOut: {}, microFadeSeconds: MICRO });
    });
});

/** A rate-1 playback heard from `startTime`, with no fades. */
function heardClip(startTime: number, durationSeconds: number): AudioGraphClipPlayback {
    return {
        trackId: 'track-a',
        source: { sourceId: 'take' },
        startTime,
        sourceOffsetSeconds: 0,
        durationSeconds,
        playbackRate: 1,
        gain: 1,
        fade: { microFadeSeconds: MICRO },
    };
}

type FrameShape = Readonly<{
    startFrame: number;
    durationFrames: number;
    passScope: AudioGraphClipPlayback['passScope'];
}>;

function frameShapes(playbacks: readonly AudioGraphClipPlayback[]): FrameShape[] {
    return playbacks.map(({ startTime, durationSeconds, passScope }) => ({
        startFrame: Math.round(startTime * SAMPLE_RATE),
        durationFrames: Math.round(durationSeconds * SAMPLE_RATE),
        passScope,
    }));
}

/** Integer floor division, exact for any frame count. */
function passIndex(frames: number, loopFrames: number): bigint {
    const quotient = BigInt(frames) / BigInt(loopFrames);
    return frames < 0 && BigInt(frames) % BigInt(loopFrames) !== 0n ? quotient - 1n : quotient;
}

/** How many loop passes the frames `[from, to)` past the loop end cross. */
function wrappedPassCount(
    input: Readonly<{ fromFrame: number; toFrame: number; endFrame: number; loopFrames: number }>
): number {
    const { fromFrame, toFrame, endFrame, loopFrames } = input;
    if (fromFrame >= toFrame) {
        return 0;
    }
    return Number(passIndex(toFrame - 1 - endFrame, loopFrames) - passIndex(fromFrame - endFrame, loopFrames)) + 1;
}

type FrameSpan = Readonly<{ from: number; to: number }>;

/** The frames each part sounds inside the loop on a pass after a wrap, in order. */
function framesHeardAfterWrap(
    parts: readonly AudioGraphClipPlayback[],
    startFrame: number,
    endFrame: number
): FrameSpan[] {
    const spans: FrameSpan[] = [];
    for (const part of parts) {
        const from = Math.max(startFrame, Math.round(part.startTime * SAMPLE_RATE));
        const to = Math.min(
            endFrame,
            Math.round(part.startTime * SAMPLE_RATE) + Math.round(part.durationSeconds * SAMPLE_RATE)
        );
        if (part.passScope !== 'entry-pass' && from < to) {
            spans.push({ from, to });
        }
    }
    return spans.sort((left, right) => left.from - right.from);
}

describe('splitPlaybackAtLoopSeam pass counting', () => {
    it('ends on a short loop whose seams fall between float steps', () => {
        // A 0.6 s loop under a 1.5 s delay, heard 1.5 to 2.1: a cursor added
        // up in seconds stops one rounding short of the seam at 1.8 and never
        // gets past it.
        const parts = split({
            playback: heardClip(1.5, 0.6),
            delaySeconds: 1.5,
            loop: { startSeconds: 0, endSeconds: 0.6 },
        });

        expect(frameShapes(parts)).toEqual([
            { startFrame: 72_000, durationFrames: 28_800, passScope: 'every-pass' },
            { startFrame: 14_400, durationFrames: 14_400, passScope: 'after-wrap' },
            { startFrame: 0, durationFrames: 14_400, passScope: 'after-wrap' },
        ]);
    });

    it('lands a delay of whole loops on the same pass position, in one part', () => {
        // The whole 4 s loop, written 4 to 8, under an 8 s delay: heard 12 to
        // 16, it ends exactly on a seam and must not open an empty pass there.
        const parts = split({ playback: heardClip(12, 4), delaySeconds: 8, loop: LOOP });

        expect(frameShapes(parts)).toEqual([
            { startFrame: 576_000, durationFrames: 192_000, passScope: 'every-pass' },
            { startFrame: 192_000, durationFrames: 192_000, passScope: 'after-wrap' },
        ]);
    });

    it('cuts a delay of thousands of loops into the passes the clip spans, not the loops it skipped', () => {
        // 5,000 loops and a quarter second late: written 0.1 to 0.5, heard
        // 3000.35 to 3000.75, which straddles one seam.
        const parts = split({
            playback: heardClip(3000.35, 0.4),
            delaySeconds: 0.6 * 5000 + 0.25,
            loop: { startSeconds: 0, endSeconds: 0.6 },
        });

        expect(parts.length).toBeLessThanOrEqual(3);
        expect(frameShapes(parts).slice(1)).toEqual([
            { startFrame: 16_800, durationFrames: 12_000, passScope: 'after-wrap' },
            { startFrame: 0, durationFrames: 7_200, passScope: 'after-wrap' },
        ]);
    });

    it('refuses a loop of no length or less, leaving the playback whole', () => {
        const playback = heardClip(1.5, 0.6);
        for (const loop of [
            { startSeconds: 1, endSeconds: 1 },
            { startSeconds: 1, endSeconds: 0.5 },
        ]) {
            expect(split({ playback, delaySeconds: 1.5, loop })).toEqual([playback]);
        }
    });

    it('cuts on whole frames, so parts meeting between two frames leave none silent or doubled', () => {
        // Heard from frame 10.4 for 45 frames; the delayed loop start falls on
        // frame 20.8. Parts placed from their own seconds would end on frame
        // 20 and start again on 21, a frame of silence inside the sound.
        const frame = 1 / SAMPLE_RATE;
        const parts = split({
            playback: heardClip(10.4 * frame, 45 * frame),
            delaySeconds: 20.8 * frame,
            loop: { startSeconds: 0, endSeconds: 30 * frame },
        });

        expect(frameShapes(parts)).toEqual([
            { startFrame: 10, durationFrames: 11, passScope: 'entry-pass' },
            { startFrame: 21, durationFrames: 34, passScope: 'every-pass' },
            // The overshoot folds back to end on frame 21, where the loop's
            // own delayed material starts.
            { startFrame: 0, durationFrames: 21, passScope: 'after-wrap' },
        ]);
    });

    it('places every part on whole frames that tile the playback and meet at the fold, for any loop, delay, clip and rate', () => {
        const random = createSeededRandom(7610);
        const frameOf = (seconds: number): number => Math.round(seconds * SAMPLE_RATE);
        let splitDraws = 0;
        let foldDraws = 0;
        const unmetFolds: string[] = [];
        for (let draw = 0; draw < 2_000; draw++) {
            const startSeconds = random() * 10;
            // Loops down to one hundredth of a second, so short loops and huge
            // overshoots both occur.
            const loopSeconds = 0.01 + random() * (random() < 0.5 ? 0.5 : 5);
            const loop = { startSeconds, endSeconds: startSeconds + loopSeconds };
            const delaySeconds = random() * loopSeconds * (random() < 0.2 ? 2_000 : 4);
            const writtenStart = startSeconds - 2 * loopSeconds + random() * 5 * loopSeconds;
            const durationSeconds = 0.001 + random() * 4 * loopSeconds;
            const playbackRate = random() < 0.5 ? 1 : 0.25 + random() * 3;
            const playback = { ...heardClip(writtenStart + delaySeconds, durationSeconds), playbackRate };
            const context = JSON.stringify({ draw, loop, delaySeconds, playback });

            const parts = split({ playback, delaySeconds, loop });
            if (parts.length === 1 && parts[0] === playback) {
                continue;
            }
            splitDraws++;

            // Each edge the engine rounds is already a whole frame.
            for (const part of parts) {
                expect(part.startTime * SAMPLE_RATE, context).toBeCloseTo(frameOf(part.startTime), 6);
                expect(part.durationSeconds * SAMPLE_RATE, context).toBeCloseTo(frameOf(part.durationSeconds), 6);
            }

            // The parts that stay in place tile the frames the uncut playback
            // holds, head to tail, each reading on from where the last ended.
            const headFrame = frameOf(playback.startTime);
            const tailFrame = headFrame + frameOf(durationSeconds);
            let cursorFrame = headFrame;
            let cursorSource = playback.sourceOffsetSeconds;
            for (const part of parts.filter((candidate) => candidate.passScope !== 'after-wrap')) {
                expect(frameOf(part.startTime), context).toBe(cursorFrame);
                expect(part.sourceOffsetSeconds, context).toBeCloseTo(cursorSource, 9);
                cursorFrame += frameOf(part.durationSeconds);
                cursorSource += part.durationSeconds * playbackRate;
            }
            expect(cursorFrame, context).toBe(tailFrame);

            // The wrapped stretch: the delayed material past the loop end, as
            // long as the delay the loop start was cut on.
            const startFrame = frameOf(startSeconds);
            const endFrame = frameOf(loop.endSeconds);
            const loopFrames = endFrame - startFrame;
            const cutFrame = frameOf(startSeconds + delaySeconds);
            const fromFrame = Math.max(headFrame, cutFrame, endFrame);
            const toFrame = Math.min(tailFrame, endFrame + cutFrame - startFrame);
            const wrapped = parts.filter((part) => part.passScope === 'after-wrap');
            expect(wrapped.length, context).toBe(wrappedPassCount({ fromFrame, toFrame, endFrame, loopFrames }));
            let wrappedFrames = 0;
            let wrappedSource = ((fromFrame - headFrame) / SAMPLE_RATE) * playbackRate;
            for (const part of wrapped) {
                expect(part.durationSeconds, context).toBeGreaterThan(0);
                expect(frameOf(part.startTime), context).toBeGreaterThanOrEqual(startFrame);
                expect(frameOf(part.startTime) + frameOf(part.durationSeconds), context).toBeLessThanOrEqual(endFrame);
                expect(part.sourceOffsetSeconds, context).toBeCloseTo(wrappedSource, 9);
                wrappedFrames += frameOf(part.durationSeconds);
                wrappedSource += part.durationSeconds * playbackRate;
            }
            expect(wrappedFrames, context).toBe(Math.max(0, toFrame - fromFrame));

            // A pass after a wrap: what sounds inside the loop never overlaps,
            // and a fold that holds the whole overshoot ends exactly where the
            // loop's own delayed material starts.
            const afterWrap = framesHeardAfterWrap(parts, startFrame, endFrame);
            for (let index = 1; index < afterWrap.length; index++) {
                expect(afterWrap[index]!.from, context).toBeGreaterThanOrEqual(afterWrap[index - 1]!.to);
            }
            const holdsWholeFold = headFrame <= endFrame && tailFrame >= endFrame + cutFrame - startFrame;
            const foldInsideLoop = cutFrame < endFrame && cutFrame > startFrame && headFrame <= cutFrame;
            if (foldInsideLoop && holdsWholeFold) {
                foldDraws++;
                const meetsCut =
                    afterWrap.some((span) => span.to === cutFrame) && afterWrap.some((span) => span.from === cutFrame);
                if (!meetsCut) {
                    unmetFolds.push(context);
                }
            }
        }
        expect(splitDraws).toBeGreaterThan(500);
        expect(foldDraws).toBeGreaterThan(50);
        expect(unmetFolds).toEqual([]);
    });
});
