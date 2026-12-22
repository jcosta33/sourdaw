import { describe, expect, it } from 'vitest';

import { projectOfflineAudioClipPlaybacks } from '../projectOfflineAudioClipPlaybacks';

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
});
