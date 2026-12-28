import { describe, expect, it } from 'vitest';

import { projectPpqEndpoints } from '#/modules/Transport/useCases';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';

/**
 * #4988, first consequence, audio: trimming a looped clip's start must show a
 * different portion of the same loop, not slide the read window. The clip's
 * passes read the loop region the clip was looped with, cyclically, entering
 * at the trim advance's phase — one pass projects as two contiguous playbacks
 * across the region wrap, and nothing past the region end is ever read. A clip
 * without an anchor keeps the pre-anchor read, whose window slid with the
 * trim, exactly as before.
 *
 * Numbers below run at a flat 120 BPM (0.5 s per beat) through identity-ish
 * injectable maps; the source buffer holds 8 beats (4 s), so a bounding by the
 * buffer can never mask the region bound.
 */

const CLIP_BASE = {
    id: 'clip-audio',
    startBeat: 1,
    endBeat: 17,
    loopEnabled: true,
    loopLength: 4,
    stretchMode: 'off' as const,
    stretchRatio: 1,
    gain: 1,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    audioOffsetBeats: 1,
};

function project(input: { loopOriginBeat: number | undefined }): ReturnType<typeof projectOfflineAudioClipPlaybacks> {
    return projectOfflineAudioClipPlaybacks({
        clip: { ...CLIP_BASE, loopOriginBeat: input.loopOriginBeat },
        bufferDurationSeconds: 4,
        regionStartBeat: 0,
        regionStartSec: 0,
        durationSeconds: 40,
        compensationDelay: 0,
        projectBeatToSeconds: (beat) => beat * 0.5,
        resolveTempoAtBeat: () => 120,
    });
}

describe('projectOfflineAudioClipPlaybacks with a loop anchor', () => {
    it.each([0, 1])('reads canonical source second %s after placement crosses a tempo change', (sourceSeconds) => {
        const clip = {
            ...CLIP_BASE,
            startBeat: 8,
            endBeat: 12,
            loopEnabled: false,
            audioOffsetBeats: 2,
            audioOffsetSeconds: sourceSeconds,
        };
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip,
            bufferDurationSeconds: 100,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => (beat <= 4 ? beat * 0.5 : 2 + beat - 4),
            resolveTempoAtBeat: (beat) => (beat < 4 ? 120 : 60),
        });

        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]).toMatchObject({ startSec: 6, bufferOffsetSec: sourceSeconds, playDuration: 4 });
    });

    it('reads the anchored region cyclically: region tail, then wrapped head', () => {
        // Trimmed one beat past the anchor at 0: the pass entering at source
        // beat 1 plays the region tail [1, 4) and then its wrapped head [0, 1).
        const playbacks = project({ loopOriginBeat: 0 });

        expect(playbacks).toHaveLength(8); // 4 passes x 2 segments
        const headTail = playbacks[0]!;
        const headWrap = playbacks[1]!;
        expect(headTail).toMatchObject({ startSec: 0.5, bufferOffsetSec: 0.5, playDuration: 1.5 });
        expect(headWrap).toMatchObject({ startSec: 2.0, bufferOffsetSec: 0, playDuration: 0.5 });
        // The wrap seam is contiguous: the wrapped head starts exactly where
        // the region tail ends.
        expect(headWrap.startSec).toBeCloseTo(headTail.startSec + headTail.playDuration, 9);
    });

    it('keeps the anchored two-segment read for a leftward trim (negative advance)', () => {
        // The leftward population through the real projector: the clip was
        // looped at beat 4 (anchor 4), then its head extended left to 2 —
        // advance = 2 − 4 = −2. The pass enters at phase positiveModulo(−2, 4)
        // = 2 and the recovered region sits at offset − (−2) = offset + 2 =
        // [3, 7): each pass projects as the region tail (source [5, 7)) then
        // its wrapped head (source [3, 5)). A Math.max(0, advance) clamp at
        // the read site slides the read back to the unsplit offset window
        // [1, 5) — the exact regression this case pins.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: { ...CLIP_BASE, startBeat: 2, endBeat: 10, loopOriginBeat: 4 },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks).toHaveLength(4); // 2 passes x 2 segments
        expect(playbacks[0]).toMatchObject({ startSec: 1, bufferOffsetSec: 2.5, playDuration: 1 });
        expect(playbacks[1]).toMatchObject({ startSec: 2, bufferOffsetSec: 1.5, playDuration: 1 });
        // The wrap seam is contiguous, and the second pass repeats the read.
        expect(playbacks[1]!.startSec).toBeCloseTo(playbacks[0]!.startSec + playbacks[0]!.playDuration, 9);
        expect(playbacks[2]).toMatchObject({ startSec: 3, bufferOffsetSec: 2.5, playDuration: 1 });
        expect(playbacks[3]).toMatchObject({ startSec: 4, bufferOffsetSec: 1.5, playDuration: 1 });
    });

    it('never reads past the region end in any pass', () => {
        const playbacks = project({ loopOriginBeat: 0 });
        for (const playback of playbacks) {
            const readEndSec = playback.bufferOffsetSec + playback.playDuration * playback.playbackRate;
            expect(readEndSec).toBeLessThanOrEqual(2 + 1e-9);
        }
    });

    it('repeats the same read every pass', () => {
        const playbacks = project({ loopOriginBeat: 0 });
        const firstTail = playbacks[0]!;
        const firstWrap = playbacks[1]!;
        const secondTail = playbacks[2]!;
        expect(secondTail).toMatchObject({
            startSec: firstTail.startSec + 2,
            bufferOffsetSec: firstTail.bufferOffsetSec,
            playDuration: firstTail.playDuration,
        });
        expect(playbacks[3]).toMatchObject({ bufferOffsetSec: firstWrap.bufferOffsetSec });
    });

    it('reads exactly the pre-anchor window for an anchored clip that was never trimmed', () => {
        // Advance zero: one segment per pass, reading [offset, offset + loop).
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: { ...CLIP_BASE, startBeat: 1, endBeat: 17, audioOffsetBeats: 0, loopOriginBeat: 1 },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });
        expect(playbacks[0]).toMatchObject({ startSec: 0.5, bufferOffsetSec: 0, playDuration: 2 });
        expect(playbacks).toHaveLength(4);
    });
});

describe('projectOfflineAudioClipPlaybacks at the region end with a pre-rolled head segment', () => {
    it('still plays the wrapped segment that starts before the end when the head sounds only after it', () => {
        // The head segment is placed at 0.5 s but its source starts 3 s before the file, so it sounds
        // from 3.5 s, past the 2.5 s region end. The wrapped segment placed at 2 s starts inside the
        // region and plays up to its end.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                loopOriginBeat: 0,
                audioOffsetSeconds: -3,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: -3,
                audioLoopPassOriginBeat: 1,
            },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            regionEndSeconds: 2.5,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]).toMatchObject({ startSec: 2, bufferOffsetSec: 0, playDuration: 0.5 });
    });
});

describe('projectOfflineAudioClipPlaybacks without a region end, as live playback calls it', () => {
    it("plays the wrapped segment live playback dropped when the head's pre-roll pushed it past the span end", () => {
        // Fixes a miss that predates the region end: the same looped clip, with only the 2.5 s span
        // bound. The head is placed at 0.5 s but sounds from 3.5 s; the early exit read that as the
        // pass being over and dropped the wrapped segment placed at 2 s, which starts inside the span.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                loopOriginBeat: 0,
                audioOffsetSeconds: -3,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: -3,
                audioLoopPassOriginBeat: 1,
            },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 2.5,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]).toMatchObject({ startSec: 2, bufferOffsetSec: 0, playDuration: 0.5 });
    });

    it("plays the later loop passes live playback dropped with the wrapped segment when the head's pre-roll pushed it past the span end", () => {
        // Pass 0's head is placed at 0.5 s but its source starts 3 s before the file, so it sounds from
        // 3.5 s, past the 3 s span. Main returned at that head and dropped the whole clip. Now the wrapped
        // segment placed at 2 s plays, and so does pass 1, which starts at 2.5 s: later heads enter the
        // source at 0, with no pre-roll. Pass 1's wrapped segment is placed at 4 s, past the span.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                loopOriginBeat: 0,
                audioOffsetSeconds: -3,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: 0,
                audioLoopPassOriginBeat: 1,
            },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 3,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks).toHaveLength(2);
        expect(playbacks[0]).toMatchObject({ startSec: 2, bufferOffsetSec: 0, playDuration: 0.5 });
        expect(playbacks[1]).toMatchObject({ startSec: 2.5, bufferOffsetSec: 0, playDuration: 1.5 });
    });
});

describe('projectOfflineAudioClipPlaybacks cut by the region end', () => {
    // A 64-beat clip looping every 4 beats (2 s at 120 BPM): the passes start at 0, 2, 4, 6 s, and so on.
    const LONG_CLIP = {
        ...CLIP_BASE,
        startBeat: 0,
        endBeat: 64,
        audioOffsetBeats: 0,
        loopOriginBeat: undefined,
    };

    function projectUntil(
        clip: typeof LONG_CLIP,
        regionEndSeconds: number,
        { bufferDurationSeconds = 4, compensationDelay = 0 } = {}
    ) {
        return projectOfflineAudioClipPlaybacks({
            clip,
            bufferDurationSeconds,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            regionEndSeconds,
            compensationDelay,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });
    }

    // Beats 0-16 at 120 BPM: 8 s of clip with drawn 4 s fades at each end.
    const FADED_CLIP = {
        ...CLIP_BASE,
        startBeat: 0,
        endBeat: 16,
        loopEnabled: false,
        audioOffsetBeats: 0,
        loopOriginBeat: undefined,
        fadeInBeats: 8,
        fadeOutBeats: 8,
    };

    function projectFaded(regionEndSeconds: number | undefined, compensationDelay = 0) {
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: FADED_CLIP,
            bufferDurationSeconds: 10,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            regionEndSeconds,
            compensationDelay,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });
        expect(playbacks).toHaveLength(1);
        return playbacks[0]!;
    }

    it('keeps the uncut length and fade stamps of a clip the region end cuts, and states where it stops', () => {
        expect(projectFaded(6)).toMatchObject({
            startSec: 0,
            playDuration: 8,
            cutAfterSec: 6,
            fadeIn: { userEndSec: 4 },
            fadeOut: { userStartSec: 4 },
        });
    });

    it.each([6, 3, 7])('changes nothing but the cut of a clip cut at %s s', (regionEndSeconds) => {
        expect(projectFaded(regionEndSeconds)).toEqual({ ...projectFaded(undefined), cutAfterSec: regionEndSeconds });
    });

    it('moves the cut with a latency compensation delay', () => {
        const delayed = projectFaded(6, 0.5);

        expect(delayed.startSec).toBe(0.5);
        expect(delayed.startSec + delayed.cutAfterSec!).toBe(6.5);
        expect(delayed.playDuration).toBe(8);
    });

    it('states no cut on a clip that ends before the region end', () => {
        expect(projectFaded(10)).toEqual(projectFaded(undefined));
        expect(projectFaded(10)).not.toHaveProperty('cutAfterSec');
    });

    it('states no cut on a last pass whose own tail fade ends at the region end', () => {
        expect(projectFaded(8)).not.toHaveProperty('cutAfterSec');
    });

    it.each([40, 8])(
        'cuts the last pass whose wrapped tail falls past the region end, in a %s s render',
        (renderSeconds) => {
            // The last pass plays the region tail from 6.5 s to 8 s, then the wrapped head to 8.5 s.
            const uncut = project({ loopOriginBeat: 0 });
            const cut = projectOfflineAudioClipPlaybacks({
                clip: { ...CLIP_BASE, loopOriginBeat: 0 },
                bufferDurationSeconds: 4,
                regionStartBeat: 0,
                regionStartSec: 0,
                durationSeconds: renderSeconds,
                regionEndSeconds: 8,
                compensationDelay: 0,
                projectBeatToSeconds: (beat) => beat * 0.5,
                resolveTempoAtBeat: () => 120,
            });

            expect(cut).toEqual([...uncut.slice(0, -2), { ...uncut[uncut.length - 2]!, cutAfterSec: 1.5 }]);
        }
    );

    it('cuts a playback the region end stops in a pass that is not the clip’s last, and no earlier one', () => {
        // The region ends at beat 14 (7 s), inside the pass that starts at 6 s and would run to 8 s.
        const playbacks = projectUntil(LONG_CLIP, 7);

        expect(playbacks).toHaveLength(4);
        const cut = playbacks[3]!;
        expect(cut).toMatchObject({ startSec: 6, playDuration: 2, cutAfterSec: 1 });
        expect(playbacks.map((playback) => playback.fadeOut)).toEqual([undefined, undefined, undefined, undefined]);
        expect(playbacks.slice(0, 3).map((playback) => playback.cutAfterSec)).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });

    it.each([0, 0.1])(
        'cuts a pass that ends exactly on the region end of a clip that continues, delayed by %s s',
        (compensationDelay) => {
            // The region ends at beat 16 (8 s), where the pass that starts at 6 s ends by itself.
            const playbacks = projectUntil(LONG_CLIP, 8, { compensationDelay });

            expect(playbacks).toHaveLength(4);
            const last = playbacks[3]!;
            expect(last.startSec + last.playDuration).toBeCloseTo(8 + compensationDelay, 9);
            expect(playbacks.map((playback) => playback.fadeOut)).toEqual([undefined, undefined, undefined, undefined]);
            expect(last.cutAfterSec).toBeCloseTo(last.playDuration, 9);
            expect(playbacks.slice(0, 3).map((playback) => playback.cutAfterSec)).toEqual([
                undefined,
                undefined,
                undefined,
            ]);
        }
    );

    it('stamps nothing on a pass whose material runs out before the region end', () => {
        // 1 s of material in 2 s passes: the last pass to start before 8 s falls silent at 7 s.
        const playbacks = projectUntil(LONG_CLIP, 8, { bufferDurationSeconds: 1 });

        expect(playbacks.map((playback) => playback.fadeOut)).toEqual([undefined, undefined, undefined, undefined]);
        expect(playbacks.filter((playback) => playback.cutAfterSec !== undefined)).toEqual([]);
    });

    it('keeps the drawn fade-out of the last pass when the region end cuts it (guard)', () => {
        // 16 beats, a 4-beat fade-out from beat 12 (6 s); the last pass runs 6-8 s and the region ends at 7 s.
        const playbacks = projectUntil({ ...LONG_CLIP, endBeat: 16, fadeOutBeats: 4 }, 7);
        const cut = playbacks[playbacks.length - 1]!;

        expect(cut.startSec + cut.cutAfterSec!).toBe(7);
        expect(cut.playDuration).toBe(2);
        expect(cut.fadeOut).toEqual({ userStartSec: 6 });
    });

    // The production projector rounds every beat to a whole sample frame, so a pass end and a region end
    // that name the same beat can land one frame apart.
    it.each([
        { tempo: 128, startBeat: 0, endBeat: 8, loopLength: 2 / 3, regionEndBeat: 4 },
        { tempo: 96, startBeat: 1 / 3, endBeat: 1 / 3 + 16, loopLength: 4 / 3, regionEndBeat: 7 },
    ])(
        'cuts the pass that frame rounding leaves one sample off the region end at $tempo BPM',
        ({ tempo, startBeat, endBeat, loopLength, regionEndBeat }) => {
            const sampleRate = 44_100;
            const projectBeats = (startPpq: number, endPpq: number) =>
                projectPpqEndpoints({ startPpq, endPpq, defaultTempo: tempo, sampleRate, changes: [] });
            const regionEndSeconds = projectBeats(0, regionEndBeat).durationSeconds;

            const playbacks = projectOfflineAudioClipPlaybacks({
                clip: { ...LONG_CLIP, startBeat, endBeat, loopLength },
                bufferDurationSeconds: 4,
                regionStartBeat: 0,
                regionStartSec: 0,
                durationSeconds: 40,
                regionEndSeconds,
                compensationDelay: 0,
                projectBeatToSeconds: (beat) => projectBeats(beat, beat).startSeconds,
                resolveTempoAtBeat: () => tempo,
            });

            const last = playbacks[playbacks.length - 1]!;
            const lastEndFrame = Math.round((last.startSec + last.playDuration) * sampleRate);
            expect(Math.abs(lastEndFrame - Math.round(regionEndSeconds * sampleRate))).toBeLessThanOrEqual(1);
            expect(last.fadeOut).toBeUndefined();
            expect(Math.abs(last.cutAfterSec! - last.playDuration)).toBeLessThanOrEqual(1 / sampleRate);
            expect(playbacks.filter((playback) => playback.playDuration < MICRO_FADE_SECONDS)).toEqual([]);
            const earlier = playbacks.slice(0, -1);
            expect(earlier.filter((playback) => playback.fadeOut !== undefined)).toEqual([]);
            expect(earlier.filter((playback) => playback.cutAfterSec !== undefined)).toEqual([]);
        }
    );

    it('leaves a playback whole when no region end cuts it', () => {
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: LONG_CLIP,
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 7,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks.map((playback) => playback.fadeOut)).toEqual([undefined, undefined, undefined, undefined]);
        expect(playbacks.filter((playback) => playback.cutAfterSec !== undefined)).toEqual([]);
    });
});

describe('projectOfflineAudioClipPlaybacks without a loop anchor (legacy projects)', () => {
    it('keeps the pre-anchor sliding window exactly', () => {
        // The same trimmed state as the anchored case: offset 1, no anchor.
        // The pass reads [1, 5) linearly — one playback of the full pass, and
        // material past the region end (2 s) is read. This is the behavior a
        // project written before the anchor keeps.
        const playbacks = project({ loopOriginBeat: undefined });
        const first = playbacks[0]!;

        expect(first).toMatchObject({ startSec: 0.5, bufferOffsetSec: 0.5, playDuration: 2 });
        const readEndSec = first.bufferOffsetSec + first.playDuration * first.playbackRate;
        expect(readEndSec).toBeCloseTo(2.5, 9);
    });
});

describe('projectOfflineAudioClipPlaybacks with a stale anchor while the loop is off', () => {
    it('degenerates to the single pre-change read', () => {
        // The clip was looped, trimmed one beat, then unlooped: `setClipLoop`
        // deliberately keeps the anchor at 0, and with the loop off the pass
        // length is the full visual 16 beats. The stale anchor must be inert —
        // the anchored projection would split every pass into region tail and
        // wrapped head around a boundary nothing loops on, replaying the
        // file's head at the tail. One playback, reading the offset.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: { ...CLIP_BASE, loopEnabled: false, loopOriginBeat: 0 },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]).toMatchObject({ startSec: 0.5, bufferOffsetSec: 0.5, playDuration: 3.5 });
    });
});

describe('projectOfflineAudioClipPlaybacks fade parity on a dead head segment', () => {
    it('carries the drawn fade in on the first playback it emits — the wrapped tail', () => {
        // The two-segment split's parity case: loop 4, start 8/end 20, offset
        // 5, anchor 5 — advance 3, entry 3, region [2, 6) — with a 4-beat
        // buffer (2 s at 120 BPM) and fadeInBeats 4. Each pass's head segment
        // reads from source beat 5 (2.5 s), at or past the buffer's end, so it
        // emits nothing; the pass's first sounding material is its wrapped
        // tail (source [2, 4)). The fade belongs to the first playback that
        // actually emits — the tail — not to the head's index: a playback
        // whose predecessor emitted no sound continues no unbroken sound, so
        // `scheduleOfflineClipSource`'s absence rule does not cover it. The
        // live scheduler already holds this law (the fade anchors at the
        // pass's first sound, `startedSegments[0]`, ramping 0 → 1 over 0.5 s
        // from 4.5 s); emitting `fadeIn: { userEndSec: 6 }` on this playback
        // prints the identical ramp after the shared #2867 clamp
        // (`6 − 4.5 = 1.5 s` held to half the 1 s play duration).
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                startBeat: 8,
                endBeat: 20,
                loopLength: 4,
                loopOriginBeat: 5,
                audioOffsetBeats: 5,
                fadeInBeats: 4,
            },
            bufferDurationSeconds: 2,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        // Three passes; every head segment is dead, so one playback per pass.
        expect(playbacks).toHaveLength(3);
        // The wrapped tail is the first emitted playback and carries the fade.
        expect(playbacks[0]).toMatchObject({
            startSec: 4.5,
            bufferOffsetSec: 1,
            playDuration: 1,
            fadeIn: { userEndSec: 6 },
        });
        // Later passes continue the (now unbroken) sound: no re-fade.
        expect(playbacks[1]!.fadeIn).toBeUndefined();
        expect(playbacks[2]!.fadeIn).toBeUndefined();
        // The last playback still carries the pass's fade out.
        expect(playbacks[2]!.fadeOut).toBeDefined();
    });

    it('keeps the fade on the head segment when the head actually sounds', () => {
        // Head-alive control for the same figures: a 16-beat buffer (8 s)
        // keeps the head's read (source beat 5) inside the material, so the
        // first emitted playback is the head and the fade stays there.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                startBeat: 8,
                endBeat: 20,
                loopLength: 4,
                loopOriginBeat: 5,
                audioOffsetBeats: 5,
                fadeInBeats: 4,
            },
            bufferDurationSeconds: 8,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        // Both segments per pass: head (source [5, 6)) then tail ([2, 4)).
        expect(playbacks).toHaveLength(6);
        expect(playbacks[0]).toMatchObject({
            startSec: 4,
            bufferOffsetSec: 2.5,
            playDuration: 0.5,
            fadeIn: { userEndSec: 6 },
        });
        // The wrapped tail follows a sounding head: unbroken, no re-fade.
        expect(playbacks[1]!.fadeIn).toBeUndefined();
    });
});

describe('projectOfflineAudioClipPlaybacks fade parity on a dead tail segment', () => {
    it('carries the drawn fade out on the last playback the pass emits when the wrapped tail is dead', () => {
        // The tail twin of the dead-head case below: loop 4, start 3/end 7,
        // offset −0.5, anchor 0 — advance 3, entry 3, region [−3.5, 0.5) —
        // with a 4 s buffer and fadeOutBeats 1. The pass's wrapped tail
        // segment reads from source beat −3.5, so its 1.75 s pre-roll
        // consumes its entire span and `playDuration` lands at zero: the
        // tail emits nothing. Keyed on the tail's index, the pass shipped
        // with no end fade at all while the live seam ramped the shared fade
        // node to zero on `startedSegments[startedSegments.length - 1]` —
        // the head segment, the last sound the pass actually emitted. The
        // fade out belongs there.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                startBeat: 3,
                endBeat: 7,
                loopLength: 4,
                loopOriginBeat: 0,
                audioOffsetBeats: -0.5,
                fadeOutBeats: 1,
            },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        // The wrapped tail emitted nothing: the head segment is the pass's
        // only playback, and it carries the pass's fade out.
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]).toMatchObject({
            startSec: 1.75,
            bufferOffsetSec: 0,
            playDuration: 0.25,
            fadeOut: { userStartSec: 3 },
        });
    });

    it('keeps the fade out on the tail segment when the tail actually sounds', () => {
        // Tail-alive control for the same shape: offset 1 (region [−2, 2))
        // shrinks the wrapped tail's pre-roll to 1 s, inside its 1.5 s span,
        // so the pass emits head then tail and the fade out sits on the tail
        // — the last playback the pass emits, exactly where the index-keyed
        // stamp put it before.
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                ...CLIP_BASE,
                startBeat: 3,
                endBeat: 7,
                loopLength: 4,
                loopOriginBeat: 0,
                audioOffsetBeats: 1,
                fadeOutBeats: 1,
            },
            bufferDurationSeconds: 4,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });

        expect(playbacks).toHaveLength(2);
        expect(playbacks[0]!.fadeOut).toBeUndefined();
        expect(playbacks[1]).toMatchObject({ fadeOut: { userStartSec: 3 } });
    });
});

describe('projectOfflineAudioClipPlaybacks split continuity on a stretched looped clip', () => {
    // The split write law (#4988) on the audio arm, measured at the projector:
    // the fragment's offset advances by the media delta the runtimes played
    // over the cut (`timelineSplitDelta * stretch`), so the anchor it carries
    // must shift by `timelineSplitDelta - contentSplitDelta` — only then does
    // the recovered region `offset - advance` survive and the fragment enter
    // on the same source position its source read at the cut. The figures are
    // the measured regression: source [1, 9), offset 1, anchor 0, loop 4,
    // ratio 2, cut at 5 — the fragment's offset lands at 9, its carried
    // anchor at 0 + (4 - 8) = -4. Before the anchor shifted, the fragment
    // entered at source-second 2.5 while the source read 0.5 at the cut —
    // displaced by exactly `4 x (2 - 1)` source beats.
    const STRETCHED_BASE = {
        id: 'clip-audio',
        loopEnabled: true,
        loopLength: 4,
        stretchMode: 'timestretch' as const,
        stretchRatio: 2,
        gain: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
    };

    function project(clip: Record<string, unknown>): ReturnType<typeof projectOfflineAudioClipPlaybacks> {
        return projectOfflineAudioClipPlaybacks({
            clip: clip as never,
            bufferDurationSeconds: 40,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: (beat) => beat * 0.5,
            resolveTempoAtBeat: () => 120,
        });
    }

    /** The placement figures continuity reads: where, from where, how long. */
    const placementOf = (playbacks: ReturnType<typeof projectOfflineAudioClipPlaybacks>) =>
        playbacks.map((playback) => ({
            startSec: playback.startSec,
            bufferOffsetSec: playback.bufferOffsetSec,
            playDuration: playback.playDuration,
        }));

    it('enters the fragment on the source position its source read at the cut', () => {
        const source = project({
            ...STRETCHED_BASE,
            startBeat: 1,
            endBeat: 9,
            audioOffsetBeats: 1,
            loopOriginBeat: 0,
        });
        // The source's second pass is the beat span the fragment inherits:
        // two segments, entering at source beat 1 (0.5 s) and wrapping to
        // the region head (0 s).
        expect(placementOf(source)).toEqual([
            { startSec: 0.5, bufferOffsetSec: 0.5, playDuration: 1.5 },
            { startSec: 2, bufferOffsetSec: 0, playDuration: 0.5 },
            { startSec: 2.5, bufferOffsetSec: 0.5, playDuration: 1.5 },
            { startSec: 4, bufferOffsetSec: 0, playDuration: 0.5 },
        ]);

        // The fragment the split writes: start 5, offset 1 + 4 x 2 = 9,
        // anchor 0 + (4 - 8) = -4. Its projection must be the source's own
        // pass over the span it inherited.
        const fragment = project({
            ...STRETCHED_BASE,
            startBeat: 5,
            endBeat: 9,
            audioOffsetBeats: 9,
            loopOriginBeat: -4,
        });
        expect(placementOf(fragment)).toEqual(placementOf(source).slice(2));
        expect(fragment[0]).toMatchObject({ startSec: 2.5, bufferOffsetSec: 0.5, playDuration: 1.5 });
    });

    it('keeps the unstretched split unchanged: the carried anchor cancels exactly', () => {
        // The same clip with stretch off ignores its dormant ratio 2: the
        // split's media delta equals the timeline delta, the anchor shift is
        // zero, and the fragment reads the source's pass verbatim — the
        // behavior every pre-anchor spec pinned, now explicit at the
        // projector.
        const source = project({
            ...STRETCHED_BASE,
            stretchMode: 'off',
            startBeat: 1,
            endBeat: 9,
            audioOffsetBeats: 1,
            loopOriginBeat: 0,
        });
        const fragment = project({
            ...STRETCHED_BASE,
            stretchMode: 'off',
            startBeat: 5,
            endBeat: 9,
            audioOffsetBeats: 5,
            loopOriginBeat: 0,
        });
        expect(placementOf(fragment)).toEqual(placementOf(source).slice(2));
        expect(fragment[0]).toMatchObject({ startSec: 2.5, bufferOffsetSec: 0.5, playDuration: 1.5 });
    });
});

describe('first attack source continuity', () => {
    it.each([
        { entry: 0.25, firstDuration: 2, secondOffset: 4, secondStart: 3.875 },
        { entry: 1, firstDuration: 0.125, secondOffset: 1, secondStart: 2 },
    ])(
        'preserves a discontinuous reset while joining a continuous boundary: $entry',
        ({ entry, firstDuration, secondOffset, secondStart }) => {
            const playbacks = projectOfflineAudioClipPlaybacks({
                clip: {
                    ...CLIP_BASE,
                    startBeat: 3.75,
                    endBeat: 12,
                    loopLength: 4,
                    loopOriginBeat: 4,
                    stretchMode: 'repitch',
                    stretchRatio: 2,
                    audioOffsetSeconds: 0,
                    audioLoopStartSeconds: 0.25,
                    audioLoopPassEntrySeconds: entry,
                    audioLoopPassOriginBeat: 4,
                    fadeInBeats: 0.75,
                },
                bufferDurationSeconds: 10,
                regionStartBeat: 0,
                regionStartSec: 0,
                durationSeconds: 20,
                compensationDelay: 0,
                projectBeatToSeconds: (beat) => beat * 0.5,
                resolveTempoAtBeat: () => 120,
            });
            expect(playbacks[0]).toMatchObject({
                startSec: 1.875,
                bufferOffsetSec: 0,
                playDuration: firstDuration,
                fadeIn: { userEndSec: 2.25 },
            });
            expect(playbacks[1]).toMatchObject({ startSec: secondStart, bufferOffsetSec: secondOffset });
        }
    );
});
