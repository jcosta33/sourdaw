import { describe, expect, it } from 'vitest';

import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';

type FadedClip = {
    startBeat: number;
    endBeat: number;
    loopLengthBeats: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};

function playFadedClip(
    { startBeat, endBeat, loopLengthBeats, fadeInBeats, fadeOutBeats }: FadedClip,
    regionEndSeconds?: number
) {
    return projectOfflineAudioClipPlaybacks({
        clip: {
            id: 'clip-audio',
            startBeat,
            endBeat,
            loopEnabled: true,
            loopLength: loopLengthBeats,
            stretchMode: 'off',
            stretchRatio: 1,
            gain: 1,
            fadeInBeats,
            fadeOutBeats,
            audioOffsetSeconds: 0.25,
        },
        bufferDurationSeconds: 10,
        regionStartBeat: 0,
        regionStartSec: 0,
        durationSeconds: 100_000,
        regionEndSeconds,
        compensationDelay: 0,
        projectBeatToSeconds: (beat) => beat / 2,
        resolveTempoAtBeat: () => 120,
    });
}

/** What the playbacks say about passes and fades, in the terms of an exact clip of `passCount` passes. */
function readFades(clip: FadedClip, passCount: number) {
    const playbacks = playFadedClip(clip);
    const fadedOut = playbacks.flatMap((playback, index) => (playback.fadeOut ? [index] : []));
    const fadedIn = playbacks.flatMap((playback, index) => (playback.fadeIn ? [index] : []));
    const drawnStartSec = clip.fadeOutBeats > 0 ? (clip.endBeat - clip.fadeOutBeats) / 2 : undefined;
    return {
        playbacks: playbacks.length,
        audible: playbacks.filter((playback) => playback.playDuration > 1e-6).length,
        fadedOut,
        fadedIn,
        drawnFadeOut: playbacks[passCount - 1]?.fadeOut?.userStartSec === drawnStartSec,
    };
}

function expectedFades(passCount: number) {
    return { playbacks: passCount, audible: passCount, fadedOut: [passCount - 1], fadedIn: [0], drawnFadeOut: true };
}

describe('projectOfflineAudioClipPlaybacks fades on a looped clip', () => {
    it('fades out the sixth and last pass of a clip 0 to 10 looping every five thirds of a beat', () => {
        const clip = { startBeat: 0, endBeat: 10, loopLengthBeats: 5 * (1 / 3), fadeInBeats: 0, fadeOutBeats: 1 };

        expect(readFades(clip, 6)).toEqual(expectedFades(6));
    });

    const grids = [
        { grid: '1/3', step: 1 / 3 },
        { grid: '1/6', step: 1 / 6 },
        { grid: '1/5', step: 1 / 5 },
    ];
    const cases = grids.flatMap((grid) =>
        [0, 10_000].flatMap((offsetBeats) =>
            [0, 0.5].flatMap((fadeInBeats) =>
                [1, 0].map((fadeOutBeats) => ({ ...grid, offsetBeats, fadeInBeats, fadeOutBeats }))
            )
        )
    );

    it.each(cases)(
        'fades only the last pass on the $grid grid at beat $offsetBeats, fade in $fadeInBeats, out $fadeOutBeats',
        ({ step, offsetBeats, fadeInBeats, fadeOutBeats }) => {
            const mismatches: unknown[] = [];
            for (let startStep = 0; startStep < 3; startStep++) {
                for (const loopSteps of [2, 4, 5, 7]) {
                    for (let durationSteps = loopSteps + 1; durationSteps <= 36; durationSteps++) {
                        const passCount = Math.ceil(durationSteps / loopSteps);
                        const read = readFades(
                            {
                                startBeat: offsetBeats + startStep * step,
                                endBeat: offsetBeats + (startStep + durationSteps) * step,
                                loopLengthBeats: loopSteps * step,
                                fadeInBeats,
                                fadeOutBeats,
                            },
                            passCount
                        );
                        if (JSON.stringify(read) !== JSON.stringify(expectedFades(passCount))) {
                            mismatches.push({ startStep, loopSteps, durationSteps, read });
                        }
                    }
                }
            }
            expect(mismatches).toEqual([]);
        }
    );

    it('closes the last triplet pass on its fade, uncut, when the region ends on the clip end', () => {
        const clip = { startBeat: 0, endBeat: 10, loopLengthBeats: 5 * (1 / 3), fadeInBeats: 0, fadeOutBeats: 1 };

        const playbacks = playFadedClip(clip, 5);

        expect(playbacks).toHaveLength(6);
        expect(playbacks[5]?.fadeOut).toEqual({ userStartSec: 4.5 });
        expect(playbacks[5]?.cutAfterSec).toBeUndefined();
    });

    it('fades out a real short last pass of a 1.25-beat loop', () => {
        const clip = { startBeat: 0, endBeat: 5.25, loopLengthBeats: 1.25, fadeInBeats: 0, fadeOutBeats: 1 };

        expect(readFades(clip, 5)).toEqual(expectedFades(5));
        expect(playFadedClip(clip)[4]?.playDuration).toBeCloseTo(0.125, 9);
    });
});

describe('projectOfflineAudioClipPlaybacks across many loop passes', () => {
    const passNumbers = Array.from({ length: 24 }, (_, pass) => pass);
    const secondsAtBeat = (beat: number) => beat / 2;

    it.each([
        { length: '2/3', loopLengthBeats: 2 / 3, startBeat: 8 },
        { length: '2/3', loopLengthBeats: 2 / 3, startBeat: 0 },
        { length: '0.75', loopLengthBeats: 0.75, startBeat: 8 },
    ])('plays every $length-beat pass once, clip at beat $startBeat', ({ loopLengthBeats, startBeat }) => {
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                id: 'clip-audio',
                startBeat,
                endBeat: startBeat + passNumbers.length * loopLengthBeats,
                loopEnabled: true,
                loopLength: loopLengthBeats,
                stretchMode: 'off',
                stretchRatio: 1,
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                audioOffsetSeconds: 0.25,
            },
            bufferDurationSeconds: 10,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            compensationDelay: 0,
            projectBeatToSeconds: secondsAtBeat,
            resolveTempoAtBeat: () => 120,
        });
        const passSeconds = (pass: number) => secondsAtBeat(startBeat + pass * loopLengthBeats);
        const audible = playbacks.filter((playback) => playback.playDuration >= 1e-6);
        const silentPasses = passNumbers.filter(
            (pass) => !audible.some((playback) => Math.abs(playback.startSec - passSeconds(pass)) < 1e-9)
        );

        expect(silentPasses).toEqual([]);
        expect(playbacks.length - audible.length).toBe(0);
        expect(
            playbacks.map(({ startSec, playDuration, bufferOffsetSec }) => ({
                startSec,
                playDuration,
                bufferOffsetSec,
            }))
        ).toEqual(
            passNumbers.map((pass) => ({
                startSec: expect.closeTo(passSeconds(pass), 9),
                playDuration: expect.closeTo(secondsAtBeat(loopLengthBeats), 9),
                bufferOffsetSec: expect.closeTo(0.25, 9),
            }))
        );
    });

    // 24 passes of 2/3 beat from beat 8, at 120 BPM: the clip runs from 4 s to 12 s and pass n starts
    // at 4 + n/3 s. The half-beat fade-out begins at beat 23.5, 11.75 s, inside the last pass.
    const passStartSeconds = (pass: number) => 4 + pass / 3;
    const fadeOut = { userStartSec: expect.closeTo(11.75, 9) };

    it.each([
        {
            where: 'inside a middle pass',
            regionEndSeconds: 8.5,
            passCount: 14,
            lastPass: { cutAfterSec: expect.closeTo(1 / 6, 9) },
        },
        {
            where: 'inside the fade-out of the last pass',
            regionEndSeconds: 11.875,
            passCount: 24,
            lastPass: { cutAfterSec: expect.closeTo(5 / 24, 9), fadeOut },
        },
        {
            where: 'on a pass boundary',
            regionEndSeconds: 8,
            passCount: 12,
            lastPass: { cutAfterSec: expect.closeTo(1 / 3, 9) },
        },
    ])('cuts only the last pass it starts when the region ends $where', ({ regionEndSeconds, passCount, lastPass }) => {
        const playbacks = projectOfflineAudioClipPlaybacks({
            clip: {
                id: 'clip-audio',
                startBeat: 8,
                endBeat: 8 + passNumbers.length * (2 / 3),
                loopEnabled: true,
                loopLength: 2 / 3,
                stretchMode: 'off',
                stretchRatio: 1,
                gain: 1,
                fadeInBeats: 0,
                fadeOutBeats: 0.5,
                audioOffsetSeconds: 0.25,
            },
            bufferDurationSeconds: 10,
            regionStartBeat: 0,
            regionStartSec: 0,
            durationSeconds: 40,
            regionEndSeconds,
            compensationDelay: 0,
            projectBeatToSeconds: secondsAtBeat,
            resolveTempoAtBeat: () => 120,
        });
        const wholePasses = passNumbers.slice(0, passCount - 1).map((pass) => ({
            startSec: expect.closeTo(passStartSeconds(pass), 9),
            playDuration: expect.closeTo(1 / 3, 9),
        }));

        expect(
            playbacks.map((playback) => ({
                startSec: playback.startSec,
                playDuration: playback.playDuration,
                cutAfterSec: playback.cutAfterSec,
                fadeOut: playback.fadeOut,
            }))
        ).toEqual([
            ...wholePasses,
            {
                startSec: expect.closeTo(passStartSeconds(passCount - 1), 9),
                playDuration: expect.closeTo(1 / 3, 9),
                ...lastPass,
            },
        ]);
    });
});
