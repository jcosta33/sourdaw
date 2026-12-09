/**
 * The loop-seam law for one compensated clip playback (#7610): every part is a
 * window onto the playback it was cut from, and the window says which of the
 * playback's frames sound, where, and on which passes.
 *
 * Fixtures sit at binary-exact seconds so each expectation is an equality, and
 * each wrapped onset lands where a wrong rule would not: a split that does not
 * wrap emits no part at the loop start, one that wraps on the entry pass too
 * scopes it `every-pass`, and one measuring the overshoot from the loop start
 * minus the delay lands it half a second early. A part carries the playback's
 * own fields unchanged, so the engine evaluates its fades, source and gain at
 * the part's position inside the whole playback.
 */

import { describe, expect, it } from 'vitest';

import { gainEnvelopeStore, type Track } from '#/modules/Arrangement/stores';
import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

import { type AudioGraphClipPlayback } from '../../../models/AudioGraphBackend';
import { projectLiveGraphProgramme, type LiveGraphProgrammeInput } from '../projectLiveGraphProgramme';
import { splitPlaybackAtLoopSeam, type SplitPlaybackAtLoopSeamInput } from '../splitPlaybackAtLoopSeam';

const LOOP = { startSeconds: 4, endSeconds: 8 };
const DELAY = 0.5;
const MICRO = 0.005;
const SAMPLE_RATE = 48_000;

function split(input: Omit<SplitPlaybackAtLoopSeamInput, 'sampleRate'>): AudioGraphClipPlayback[] {
    return splitPlaybackAtLoopSeam({ ...input, sampleRate: SAMPLE_RATE });
}

/** A playback already placed `DELAY` late, as the live programme places it. */
function delayedClip(originalStart: number, originalEnd: number): AudioGraphClipPlayback {
    return {
        trackId: 'track-a',
        source: { sourceId: 'take' },
        startTime: originalStart + DELAY,
        sourceOffsetSeconds: 1,
        durationSeconds: originalEnd - originalStart,
        playbackRate: 2,
        gain: 0.5,
        fade: { fadeIn: { reachesFullAt: originalStart + DELAY + 0.25 }, fadeOut: {}, microFadeSeconds: MICRO },
    };
}

type WindowShape = Readonly<{
    fromFrame: number;
    toFrame: number;
    atFrame: number;
    passScope: AudioGraphClipPlayback['passScope'];
}>;

function windows(parts: readonly AudioGraphClipPlayback[]): WindowShape[] {
    return parts.map(({ window, passScope }) => {
        if (!window) {
            throw new Error('every part of a split playback is a window');
        }
        expect(window.sampleRate).toBe(SAMPLE_RATE);
        return { fromFrame: window.fromFrame, toFrame: window.toFrame, atFrame: window.atFrame, passScope };
    });
}

/** Each part with its window and scope taken off: what it says about the parent. */
function parentFields(parts: readonly AudioGraphClipPlayback[]): AudioGraphClipPlayback[] {
    return parts.map(({ window: _window, passScope: _passScope, ...parent }) => parent);
}

describe('splitPlaybackAtLoopSeam', () => {
    it('wraps the part the delay pushes past the loop end to the loop start, after a wrap only', () => {
        // Written 6 to 7.75, heard 6.5 to 8.25: the last quarter second would
        // sound past the seam, where the playhead never goes while looping.
        const playback = delayedClip(6, 7.75);
        const parts = split({ playback, delaySeconds: DELAY, loop: LOOP });

        expect(windows(parts)).toEqual([
            { fromFrame: 0, toFrame: 84_000, atFrame: 312_000, passScope: 'every-pass' },
            // The playback's frames from 1.5 s on, heard at the loop start.
            { fromFrame: 72_000, toFrame: 84_000, atFrame: 192_000, passScope: 'after-wrap' },
        ]);
        expect(parentFields(parts)).toEqual([playback, playback]);
    });

    it('plays material from before the loop start that the delay carries in on the entry pass only', () => {
        // Written 3.75 to 5, heard 4.25 to 5.5: the quarter second written
        // before the loop lands inside it and belongs to the first pass alone.
        const playback = delayedClip(3.75, 5);
        const parts = split({ playback, delaySeconds: DELAY, loop: LOOP });

        expect(windows(parts)).toEqual([
            { fromFrame: 0, toFrame: 12_000, atFrame: 204_000, passScope: 'entry-pass' },
            { fromFrame: 12_000, toFrame: 60_000, atFrame: 216_000, passScope: 'every-pass' },
        ]);
        expect(parentFields(parts)).toEqual([playback, playback]);
    });

    it('wraps only the loop material of a clip spanning the seam, and keeps the rest in place', () => {
        // Written 7 to 9: what was written before 8 wraps (8 to 8.5 heard),
        // what was written past 8 is never the loop's, so it does not.
        const parts = split({ playback: delayedClip(7, 9), delaySeconds: DELAY, loop: LOOP });

        expect(windows(parts)).toEqual([
            { fromFrame: 0, toFrame: 96_000, atFrame: 360_000, passScope: 'every-pass' },
            { fromFrame: 24_000, toFrame: 48_000, atFrame: 192_000, passScope: 'after-wrap' },
        ]);
    });

    it('takes an overshoot of a whole loop or more modulo the loop length', () => {
        // A two-second loop under a 2.5 s delay: written 3 to 6, heard 5.5 to
        // 8.5. The loop's own material (written 4 to 6, heard 6.5 to 8.5)
        // overshoots by 0.5 to 2.5 s, which folds onto 4.5 to 6 and 4 to 4.5.
        const loop = { startSeconds: 4, endSeconds: 6 };
        const playback = { ...delayedClip(3, 6), startTime: 5.5 };
        const parts = split({ playback, delaySeconds: 2.5, loop });

        expect(windows(parts)).toEqual([
            { fromFrame: 0, toFrame: 48_000, atFrame: 264_000, passScope: 'entry-pass' },
            { fromFrame: 48_000, toFrame: 144_000, atFrame: 312_000, passScope: 'every-pass' },
            { fromFrame: 48_000, toFrame: 120_000, atFrame: 216_000, passScope: 'after-wrap' },
            { fromFrame: 120_000, toFrame: 144_000, atFrame: 192_000, passScope: 'after-wrap' },
        ]);
    });

    it('leaves a playback untouched, with no window, with no delay, no loop, or no reach into the seam', () => {
        const atSeam = delayedClip(7, 7.75);
        expect(split({ playback: atSeam, delaySeconds: 0, loop: LOOP })).toEqual([atSeam]);
        expect(split({ playback: atSeam, delaySeconds: DELAY, loop: null })).toEqual([atSeam]);

        const insideLoop = delayedClip(5, 6);
        expect(split({ playback: insideLoop, delaySeconds: DELAY, loop: LOOP })).toEqual([insideLoop]);
        const beforeLoop = delayedClip(1, 2);
        expect(split({ playback: beforeLoop, delaySeconds: DELAY, loop: LOOP })).toEqual([beforeLoop]);
        expect('window' in beforeLoop).toBe(false);
    });
});

function audioTrack(clips: Track['clips']): Track {
    return {
        id: 'track-a',
        name: 'Track A',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

/** The live programme at 120 BPM with every clip's material ten seconds long. */
function programmeInput(clips: Track['clips'], loopRegion: LiveGraphProgrammeInput['loopRegion']) {
    return {
        stripTracks: [audioTrack(clips)],
        attachedInstanceIds: new Set<string>(),
        sampleRate: SAMPLE_RATE,
        defaultTempo: 120,
        changes: [],
        projectPpqEndpoints: ({ startPpq, endPpq, sampleRate }) => ({
            startSamples: startPpq * 0.5 * sampleRate,
            endSamples: endPpq * 0.5 * sampleRate,
            durationSamples: (endPpq - startPpq) * 0.5 * sampleRate,
            startSeconds: startPpq * 0.5,
            endSeconds: endPpq * 0.5,
            durationSeconds: (endPpq - startPpq) * 0.5,
        }),
        resolveTempoAtBeat: () => 120,
        readBuffer: () => ({ duration: 10, length: 480_000, sampleRate: 44_100, numberOfChannels: 2 }) as AudioBuffer,
        compensationDelaySeconds: () => DELAY,
        loopRegion,
    } satisfies LiveGraphProgrammeInput;
}

describe('splitPlaybackAtLoopSeam on the live programme’s own clip playback', () => {
    it('keeps the clip’s authored fades, source entry and gain on every part, windowed onto the uncut playback', () => {
        gainEnvelopeStore.set({ envelopes: {} });
        // Beats 15 to 17, written 7.5 to 8.5 s, heard 8 to 9 s: a fade in and
        // a fade out longer than the stretch the seam wraps.
        const clip: Track['clips'][number] = {
            id: 'faded',
            trackId: 'track-a',
            name: 'faded',
            startBeat: 15,
            endBeat: 17,
            type: 'audio',
            audioBufferId: 'take',
            audioOffsetSeconds: 1.5,
            fadeInBeats: 0.75,
            fadeOutBeats: 1.5,
            gain: 0.6,
            color: '#00ff00',
            locked: false,
            muted: false,
        };
        const uncut = projectLiveGraphProgramme(programmeInput([clip], null)).playbacksByStripId.get('track-a');
        const parts = projectLiveGraphProgramme(programmeInput([clip], LOOP)).playbacksByStripId.get('track-a');
        expect(uncut).toHaveLength(1);
        const playback = uncut![0]!;
        expect(playback.fade.fadeIn?.reachesFullAt).toBeGreaterThan(playback.startTime);
        expect(playback.fade.fadeOut?.beginsAt).toBeLessThan(playback.startTime + playback.durationSeconds);

        // The parent is heard from 8 s, the delayed loop end is 8.5 s: half a
        // second of it plays in place past the loop, every pass a transport
        // not looping reaches, and the same half second wraps to the loop
        // start after a wrap.
        expect(windows(parts!)).toEqual([
            { fromFrame: 0, toFrame: 48_000, atFrame: 384_000, passScope: 'every-pass' },
            { fromFrame: 0, toFrame: 24_000, atFrame: 192_000, passScope: 'after-wrap' },
        ]);
        expect(parentFields(parts!)).toEqual([playback, playback]);
    });

    it('preserves a 0.5 s fade-in across a 4–6 s loop cut at 3.9 s and a 20 ms tail inside a 100 ms fade-out (#7610)', () => {
        gainEnvelopeStore.set({ envelopes: {} });
        // Loop 4..6 s (beats 8..12 at 120 BPM) under 0.5 s delay: cut at 4.5 s.
        // Clip authored 3.9..5.52 s (beats 7.8..11.04), heard 4.4..6.02 s, with
        // 0.5 s fade-in (1 beat -> full at 4.9 s) and 0.1 s fade-out (0.2 beats -> starts at 5.92 s).
        const clip: Track['clips'][number] = {
            id: 'seam-faded',
            trackId: 'track-a',
            name: 'seam-faded',
            startBeat: 7.8,
            endBeat: 11.04,
            type: 'audio',
            audioBufferId: 'take',
            audioOffsetSeconds: 0.5,
            fadeInBeats: 1,
            fadeOutBeats: 0.2,
            gain: 0.75,
            color: '#00ff00',
            locked: false,
            muted: false,
        };
        const loop = { startSeconds: 4, endSeconds: 6 };
        const uncut = projectLiveGraphProgramme(programmeInput([clip], null)).playbacksByStripId.get('track-a');
        const parts = projectLiveGraphProgramme(programmeInput([clip], loop)).playbacksByStripId.get('track-a');
        expect(uncut).toHaveLength(1);
        const playback = uncut![0]!;
        expect(playback.startTime).toBeCloseTo(4.4, 12);
        expect(playback.fade.fadeIn?.reachesFullAt).toBeCloseTo(4.9, 12);
        expect(playback.fade.fadeOut?.beginsAt).toBeCloseTo(5.92, 12);

        // Entry part [0, 4800) = 4.4..4.5 s (100 ms of 500 ms fade-in);
        // body [4800, 77760) = 4.5..6.02 s;
        // wrapped tail [76800, 77760) = 20 ms (960 frames) inside 100 ms fade-out placed at 4.0 s (192,000).
        expect(windows(parts!)).toEqual([
            { fromFrame: 0, toFrame: 4_800, atFrame: 211_200, passScope: 'entry-pass' },
            { fromFrame: 4_800, toFrame: 77_760, atFrame: 216_000, passScope: 'every-pass' },
            { fromFrame: 76_800, toFrame: 77_760, atFrame: 192_000, passScope: 'after-wrap' },
        ]);
        expect(parentFields(parts!)).toEqual([playback, playback, playback]);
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
    return windows(playbacks).map(({ fromFrame, toFrame, atFrame, passScope }) => ({
        startFrame: atFrame,
        durationFrames: toFrame - fromFrame,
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
function framesHeardAfterWrap(parts: readonly WindowShape[], startFrame: number, endFrame: number): FrameSpan[] {
    const spans: FrameSpan[] = [];
    for (const part of parts) {
        const from = Math.max(startFrame, part.atFrame);
        const to = Math.min(endFrame, part.atFrame + part.toFrame - part.fromFrame);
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

    it('cuts on whole frames, the loop start rounded and the delay rounded once, so parts meet on one frame', () => {
        // Heard from frame 10.4 for 45 frames; the loop starts on frame 0.4,
        // rounded to 0, and the delay is 20.8 frames, rounded to 21. The cut
        // is their sum, frame 21; rounding the delayed loop start's seconds
        // instead (21.2) would land on the same frame here but not when the
        // two fractions straddle a half.
        const frame = 1 / SAMPLE_RATE;
        const parts = split({
            playback: heardClip(10.4 * frame, 45 * frame),
            delaySeconds: 20.8 * frame,
            loop: { startSeconds: 0.4 * frame, endSeconds: 30 * frame },
        });

        expect(frameShapes(parts)).toEqual([
            { startFrame: 10, durationFrames: 11, passScope: 'entry-pass' },
            { startFrame: 21, durationFrames: 34, passScope: 'every-pass' },
            // The overshoot folds back to end on frame 21, where the loop's
            // own delayed material starts.
            { startFrame: 0, durationFrames: 21, passScope: 'after-wrap' },
        ]);
    });

    it('places every window on whole frames that tile the playback and meet at the fold, for any loop, delay, clip and rate', () => {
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
            expect(parentFields(parts), context).toEqual(parts.map(() => playback));
            const shapes = windows(parts);

            // The window edges are whole frames inside the playback as the
            // engine places it uncut.
            const headFrame = frameOf(playback.startTime);
            const tailFrame = headFrame + frameOf(durationSeconds);
            for (const shape of shapes) {
                for (const edge of [shape.fromFrame, shape.toFrame, shape.atFrame]) {
                    expect(Number.isInteger(edge), context).toBe(true);
                }
                expect(shape.fromFrame, context).toBeGreaterThanOrEqual(0);
                expect(shape.toFrame, context).toBeLessThanOrEqual(tailFrame - headFrame);
                expect(shape.fromFrame, context).toBeLessThan(shape.toFrame);
            }

            // The windows that stay in place tile the playback head to tail,
            // each sounding where its frames already sat.
            let cursor = 0;
            for (const shape of shapes.filter((candidate) => candidate.passScope !== 'after-wrap')) {
                expect(shape.fromFrame, context).toBe(cursor);
                expect(shape.atFrame, context).toBe(headFrame + shape.fromFrame);
                cursor = shape.toFrame;
            }
            expect(cursor, context).toBe(tailFrame - headFrame);

            // The wrapped stretch: the delayed material past the loop end, up
            // to the delayed loop end — the loop's whole frames moved by the
            // delay's whole frames.
            const startFrame = frameOf(startSeconds);
            const endFrame = frameOf(loop.endSeconds);
            const loopFrames = endFrame - startFrame;
            const delayFrames = frameOf(delaySeconds);
            const cutFrame = startFrame + delayFrames;
            const fromFrame = Math.max(headFrame, cutFrame, endFrame);
            const toFrame = Math.min(tailFrame, endFrame + delayFrames);
            const wrapped = shapes.filter((shape) => shape.passScope === 'after-wrap');
            expect(wrapped.length, context).toBe(wrappedPassCount({ fromFrame, toFrame, endFrame, loopFrames }));
            let wrappedCursor = fromFrame - headFrame;
            for (const shape of wrapped) {
                expect(shape.fromFrame, context).toBe(wrappedCursor);
                expect(shape.atFrame, context).toBeGreaterThanOrEqual(startFrame);
                expect(shape.atFrame + shape.toFrame - shape.fromFrame, context).toBeLessThanOrEqual(endFrame);
                wrappedCursor = shape.toFrame;
            }
            expect(wrappedCursor - (fromFrame - headFrame), context).toBe(Math.max(0, toFrame - fromFrame));

            // A pass after a wrap: what sounds inside the loop never overlaps,
            // and a fold that holds the whole overshoot ends exactly where the
            // loop's own delayed material starts.
            const afterWrap = framesHeardAfterWrap(shapes, startFrame, endFrame);
            for (let index = 1; index < afterWrap.length; index++) {
                expect(afterWrap[index]!.from, context).toBeGreaterThanOrEqual(afterWrap[index - 1]!.to);
            }
            const holdsWholeFold = headFrame <= endFrame && tailFrame >= endFrame + delayFrames;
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
