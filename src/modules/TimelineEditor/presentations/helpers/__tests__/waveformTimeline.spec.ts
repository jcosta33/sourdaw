import { describe, expect, it } from 'vitest';

import { type Clip } from '#/modules/Arrangement/stores';
import { type TempoSourceClock } from '#/modules/Transport/stores';
import { type WarpStateLike } from '#/utils/audioWarpMap';

import { buildWaveformTimeline } from '../waveformTimeline';

const UNWARPED: WarpStateLike = { enabled: false, markers: [], originalTempo: null };
const WARPED: WarpStateLike = {
    enabled: true,
    originalTempo: 120,
    markers: [
        { originalBeat: 0, warpedBeat: 0 },
        { originalBeat: 2, warpedBeat: 3 },
        { originalBeat: 4, warpedBeat: 4 },
    ],
};
const AT_120: TempoSourceClock = { tempo: 120, changes: [] };
const FIRST_PASS = { iteration: 0, segment: 0 };
// The first change also governs every beat before it, so 120 needs a change of its own.
const slowingAt = (beat: number): TempoSourceClock => ({
    tempo: 120,
    changes: [
        { id: 'start', beat: 0, tempo: 120, curve: 'instant' },
        { id: 'slow', beat, tempo: 60, curve: 'instant' },
    ],
});

const audioClip = (overrides: Partial<Clip> = {}): Clip => ({
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip',
    startBeat: 4,
    endBeat: 8,
    type: 'audio',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#000',
    locked: false,
    muted: false,
    ...overrides,
});

const timelineOf = (clip: Clip, warpState: WarpStateLike = UNWARPED, clock: TempoSourceClock = AT_120) =>
    buildWaveformTimeline({ clip, warpState, sourceDurationSeconds: 8, clock });

describe('buildWaveformTimeline', () => {
    it('shows sixteen empty beats when there is no recording', () => {
        const timeline = buildWaveformTimeline({
            clip: audioClip(),
            warpState: UNWARPED,
            sourceDurationSeconds: null,
            clock: AT_120,
        });

        expect([timeline.contentStartBeat, timeline.contentEndBeat]).toEqual([0, 16]);
        expect(timeline.clipWindow).toBeNull();
        expect(timeline.heardSourceSecondsAt(1)).toBeNull();
    });

    it('places a trimmed recording so its head sits on the clip start', () => {
        const timeline = timelineOf(audioClip({ audioOffsetSeconds: 1 }));

        expect(timeline.originBeatOfPass(FIRST_PASS)).toBeCloseTo(2);
        expect(timeline.heardSourceSecondsAt(4)).toBeCloseTo(1);
        expect(timeline.heardSourceSecondsAt(5)).toBeCloseTo(1.5);
        expect(timeline.heardSourceSecondsAt(3)).toBeNull();
        expect(timeline.recordedSourceSecondsAt(3)).toBeCloseTo(0.5);
        expect([timeline.contentStartBeat, timeline.contentEndBeat]).toEqual([0, 22]);
    });

    it('follows a tempo change inside the clip', () => {
        const timeline = timelineOf(audioClip(), UNWARPED, slowingAt(6));

        expect(timeline.heardSourceSecondsAt(6)).toBeCloseTo(1);
        expect(timeline.heardSourceSecondsAt(7)).toBeCloseTo(2);
    });

    it('reads in the tempo at a clip start that is not beat 0', () => {
        const clip = audioClip({ startBeat: 8, endBeat: 12, audioOffsetBeats: 1 });
        const timeline = timelineOf(clip, UNWARPED, slowingAt(4));

        expect(timeline.originBeatOfPass(FIRST_PASS)).toBeCloseTo(7);
        expect(timeline.heardSourceSecondsAt(9)).toBeCloseTo(2);
    });

    it('limits a fade to half the clip', () => {
        const fadedIn = timelineOf(audioClip({ startBeat: 0, endBeat: 8, fadeInBeats: 6 }));
        const fadedBoth = timelineOf(audioClip({ startBeat: 0, endBeat: 8, fadeInBeats: 8, fadeOutBeats: 8 }));

        expect(fadedIn.heardFadeGainAt(2)).toBeCloseTo(0.5);
        expect(fadedIn.heardFadeGainAt(4)).toBeCloseTo(1);
        expect(fadedBoth.heardFadeGainAt(4)).toBeCloseTo(1);
    });

    it('fades a looped clip out over its last pass only', () => {
        const timeline = timelineOf(
            audioClip({ startBeat: 0, endBeat: 8, fadeOutBeats: 4, loopEnabled: true, loopLength: 2 })
        );

        expect(timeline.heardFadeGainAt(5)).toBeCloseTo(1);
        expect(timeline.heardFadeGainAt(5.5)).toBeCloseTo(1);
        expect(timeline.heardFadeGainAt(6.5)).toBeCloseTo(1);
        expect(timeline.heardFadeGainAt(7.5)).toBeCloseTo(0.5);
    });

    it('holds a partial end gain after the fade and scales it by the clip gain', () => {
        const timeline = timelineOf(
            audioClip({ startBeat: 0, endBeat: 8, gain: 0.8, fadeInBeats: 2, fadeInEndGain: 0.5 })
        );

        expect(timeline.heardFadeGainAt(1)).toBeCloseTo(0.2);
        expect(timeline.heardFadeGainAt(5)).toBeCloseTo(0.4);
    });

    it('starts a fade out no earlier than half way through what sounds', () => {
        // Eight seconds of source are sixteen beats, so the sound of this 32 beat clip stops at beat 16.
        const timeline = timelineOf(audioClip({ startBeat: 0, endBeat: 32, fadeOutBeats: 32 }));

        expect(timeline.heardFadeGainAt(8)).toBeCloseTo(1);
        expect(timeline.heardFadeGainAt(12)).toBeCloseTo(5 / 6);
    });

    it('reads faster by the stretch ratio only while a stretch mode is on', () => {
        const stretched = timelineOf(audioClip({ stretchMode: 'repitch', stretchRatio: 2 }));
        const unstretched = timelineOf(audioClip({ stretchMode: 'off', stretchRatio: 2 }));

        expect(stretched.heardSourceSecondsAt(6)).toBeCloseTo(2);
        expect(unstretched.heardSourceSecondsAt(6)).toBeCloseTo(1);
    });

    it('draws each pass of a loop whose head was cut', () => {
        const timeline = timelineOf(
            audioClip({
                startBeat: 6,
                endBeat: 14,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 4,
                audioOffsetSeconds: 1,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: 0,
                audioLoopPassOriginBeat: 4,
            })
        );

        expect(timeline.heardSourceSecondsAt(7)).toBeCloseTo(1.5);
        expect(timeline.heardSourceSecondsAt(9)).toBeCloseTo(0.5);
        expect(timeline.heardSourceSecondsAt(12)).toBeCloseTo(0);
        expect(timeline.recordedSourceSecondsAt(5)).toBeNull();
        expect([timeline.contentStartBeat, timeline.contentEndBeat]).toEqual([2, 18]);
    });

    it('reads through the warp map and ignores the stretch ratio while it is active', () => {
        const clip = audioClip({ startBeat: 0, stretchMode: 'repitch', stretchRatio: 2 });
        const timeline = timelineOf(clip, WARPED);

        expect(timeline.heardSourceSecondsAt(3)).toBeCloseTo(1);
        expect(timeline.originBeatOfPass(FIRST_PASS)).toBeCloseTo(0);
    });

    it('places the markers of a warped and trimmed clip where their sound is heard', () => {
        const timeline = timelineOf(audioClip({ audioOffsetSeconds: 1 }), WARPED);

        const placed = timeline.placeMarkers(WARPED.markers, 0, 20);

        // The head is one second in, warped beat 3, so file beat 0 sits at song beat 1; recorded, at beat 2.
        expect(placed.map(({ beat }) => beat)).toEqual([1, 4, 5]);
        expect(placed.map(({ originalBeat }) => originalBeat)).toEqual([2, 4, 6]);
        expect(timeline.fileBeatAt(5)).toBeCloseTo(4);
    });

    it('places a marker once in every loop pass that hears it', () => {
        const markers = [{ originalBeat: 1, warpedBeat: 1 }];
        const warpState: WarpStateLike = { enabled: true, originalTempo: 120, markers };
        const timeline = timelineOf(audioClip({ startBeat: 0, loopEnabled: true, loopLength: 4 }), warpState);

        expect(timeline.placeMarkers(markers, 0, 8).map(({ beat }) => beat)).toEqual([1, 5]);
        expect(timeline.originBeatOfPass({ iteration: 1, segment: 0 })).toBeCloseTo(4);
        expect(timeline.fileBeatAt(6)).toBeCloseTo(2);
        expect([timeline.fileBeatAt(-1), timeline.fileBeatAt(9)]).toEqual([null, null]);
    });

    it('counts a file beat on past the end of the recording and gives none before its start', () => {
        const trimmed = timelineOf(audioClip({ audioOffsetSeconds: 1 }));
        const fromZero = timelineOf(audioClip({ startBeat: 0 }));

        expect(trimmed.fileBeatAt(1)).toBeNull();
        expect(trimmed.fileBeatAt(2)).toBeCloseTo(0);
        expect(fromZero.fileBeatAt(20)).toBeCloseTo(20);
    });

    it('places a marker once per part of a cut-head loop that hears it, up to the shortened last pass', () => {
        const markers = [
            { originalBeat: 1.5, warpedBeat: 1.5 },
            { originalBeat: 3, warpedBeat: 3 },
        ];
        const timeline = timelineOf(
            audioClip({
                startBeat: 6,
                endBeat: 13,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 4,
                audioOffsetSeconds: 1,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: 0,
                audioLoopPassOriginBeat: 4,
            }),
            { enabled: true, originalTempo: 120, markers }
        );

        // Each pass reads beats 2 to 4 of the file and then 0 to 2; the last one stops one beat into the second part.
        const placed = timeline.placeMarkers(markers, 0, 20).map(({ marker, beat }) => [marker.warpedBeat, beat]);

        expect(placed).toEqual([
            [3, 7],
            [1.5, 9.5],
            [3, 11],
        ]);
    });

    it('reads a file beat through a stretch or a tempo change', () => {
        const stretched = timelineOf(audioClip({ startBeat: 0, stretchMode: 'repitch', stretchRatio: 2 }));
        const slowed = timelineOf(audioClip(), UNWARPED, slowingAt(6));

        expect(stretched.fileBeatAt(2)).toBeCloseTo(4);
        expect(slowed.fileBeatAt(7)).toBeCloseTo(4);
    });

    it('carries the recording before beat 0 at the tempo of beat 0', () => {
        const timeline = timelineOf(audioClip({ startBeat: 2, endBeat: 6, audioOffsetSeconds: 4 }));

        expect(timeline.contentStartBeat).toBeCloseTo(-6);
        expect(timeline.recordedSourceSecondsAt(-2)).toBeCloseTo(2);
    });

    it.each([
        ['unwarped', UNWARPED],
        ['warped', WARPED],
    ])('returns a song beat to itself through its file beat, %s', (_name, warpState) => {
        const timeline = timelineOf(audioClip({ audioOffsetSeconds: 1 }), warpState);

        const origin = timeline.originBeatOfPass(FIRST_PASS);
        const returned = [3, 5, 9].map((beat) => origin + (timeline.fileBeatAt(beat) ?? Number.NaN));

        expect(returned[0]).toBeCloseTo(3);
        expect(returned[1]).toBeCloseTo(5);
        expect(returned[2]).toBeCloseTo(9);
    });
});
