import { describe, expect, it, vi } from 'vitest';

import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import {
    type OfflineProjectableAudioClip,
    projectOfflineAudioClipPlaybacks,
} from '../projectOfflineAudioClipPlaybacks';
import { scheduleOfflineClipSource } from '../scheduleOfflineClipSource';

type ClipWithSkipFlags = OfflineProjectableAudioClip & {
    skipMicroFadeIn?: boolean;
    skipMicroFadeOut?: boolean;
};

function makeClip(overrides: Partial<ClipWithSkipFlags> = {}): ClipWithSkipFlags {
    return {
        id: 'clip-1',
        startBeat: 0,
        endBeat: 2,
        loopLength: undefined,
        loopEnabled: false,
        loopOriginBeat: undefined,
        stretchMode: 'off',
        stretchRatio: 1,
        gain: 1,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        audioOffsetBeats: 0,
        audioOffsetSeconds: undefined,
        audioLoopStartSeconds: undefined,
        audioLoopPassEntrySeconds: undefined,
        audioLoopPassOriginBeat: undefined,
        ...overrides,
    };
}

function project(
    clip: ClipWithSkipFlags,
    overrides: Partial<Parameters<typeof projectOfflineAudioClipPlaybacks>[0]> = {}
) {
    return projectOfflineAudioClipPlaybacks({
        clip,
        bufferDurationSeconds: 10,
        regionStartBeat: 0,
        regionStartSec: 0,
        durationSeconds: 10,
        compensationDelay: 0,
        projectBeatToSeconds: (beat) => beat * 0.5, // 120 BPM
        resolveTempoAtBeat: () => 120,
        ...overrides,
    });
}

function recordGainCalls() {
    const calls: Array<{ node: number; op: 'set' | 'linear'; gain: number; time: number }> = [];
    let nextNode = 0;
    const context = {
        createBufferSource: () => ({
            buffer: null,
            playbackRate: { value: 1 },
            connect: vi.fn(),
            start: vi.fn(),
        }),
        createGain: () => {
            const node = nextNode++;
            return {
                gain: {
                    value: 1,
                    setValueAtTime: vi.fn((gain: number, time: number) => {
                        calls.push({ node, op: 'set', gain, time });
                    }),
                    linearRampToValueAtTime: vi.fn((gain: number, time: number) => {
                        calls.push({ node, op: 'linear', gain, time });
                    }),
                },
                connect: vi.fn(),
            };
        },
        createChannelSplitter: vi.fn(),
        createChannelMerger: vi.fn(),
    } as unknown as BaseAudioContext;
    return { context, calls, destinationNode: {} as AudioNode };
}

describe('crossing loop fades in the Web Audio projection', () => {
    function capture(playback: ReturnType<typeof project>[number]) {
        const { context, calls, destinationNode } = recordGainCalls();
        const source = scheduleOfflineClipSource({
            context,
            destinationNode,
            buffer: { duration: 10 } as AudioBuffer,
            ...playback,
            crossingFades: playback.webAudioFades,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        return { calls, source };
    }

    it('carries release and attack at the same gain across the adjacent repeats', () => {
        const release = project(
            makeClip({
                endBeat: 9,
                loopEnabled: true,
                loopLength: 4,
                fadeOutBeats: 2,
            }),
            { projectWebAudioFades: true }
        );
        expect(release).toHaveLength(3);
        expect(capture(release[1]!).calls).toContainEqual({ node: 0, op: 'linear', gain: 0.5, time: 4 });
        expect(capture(release[2]!).calls).toContainEqual({ node: 0, op: 'set', gain: 0.5, time: 4 });

        const attack = project(
            makeClip({
                endBeat: 9,
                loopEnabled: true,
                loopLength: 4,
                fadeInBeats: 4.5,
            }),
            { projectWebAudioFades: true }
        );
        const outgoing = capture(attack[0]!).calls.find(
            (event) => event.node === 0 && event.op === 'linear' && event.time === 2
        );
        const incoming = capture(attack[1]!).calls.find(
            (event) => event.node === 0 && event.op === 'set' && event.time === 2
        );
        expect(outgoing?.gain).toBeCloseTo(8 / 9, 10);
        expect(incoming?.gain).toBeCloseTo(8 / 9, 10);
    });

    it('retains fractional gain at a region start and applies a separate cut', () => {
        const playbacks = project(
            makeClip({
                endBeat: 9,
                loopEnabled: true,
                loopLength: 4,
                fadeOutBeats: 2,
            }),
            {
                projectWebAudioFades: true,
                regionStartBeat: 8.25,
                regionStartSec: 4.125,
                durationSeconds: 0.2,
                regionEndSeconds: 0.2,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]!.cutAfterSec).toBeCloseTo(0.2, 10);
        const { calls, source } = capture(playbacks[0]!);
        expect(source.start).toHaveBeenCalledWith(0, expect.any(Number), 0.2);
        expect(calls[0]).toEqual({ node: 2, op: 'set', gain: 1, time: expect.closeTo(0.197, 10) });
        expect(calls).toContainEqual({ node: 0, op: 'set', gain: 0.375, time: 0 });
        expect(calls).toContainEqual({ node: 2, op: 'linear', gain: 0, time: 0.2 });
        expect(calls).toContainEqual({ node: 0, op: 'linear', gain: 0, time: 0.375 });
    });

    it('does not add Web Audio metadata to the legacy native projection', () => {
        const playbacks = project(
            makeClip({
                endBeat: 9,
                loopEnabled: true,
                loopLength: 4,
                fadeOutBeats: 2,
            })
        );
        expect(playbacks.every((playback) => playback.webAudioFades === undefined)).toBe(true);
    });
});

describe('projectOfflineAudioClipPlaybacks skipMicroFade flags', () => {
    it('omits fadeIn and fadeOut when skipMicroFadeIn and skipMicroFadeOut are true with zero user fades', () => {
        const playbacks = project(makeClip({ skipMicroFadeIn: true, skipMicroFadeOut: true }));
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.fadeIn).toBeUndefined();
        expect(playbacks[0]?.fadeOut).toBeUndefined();
    });

    it('schedules a flat unity gain node (no 3 ms ramp) when bounced clip suppresses micro-fades', () => {
        const playbacks = project(makeClip({ skipMicroFadeIn: true, skipMicroFadeOut: true }));
        const { context, calls, destinationNode } = recordGainCalls();
        scheduleOfflineClipSource({
            context,
            destinationNode,
            buffer: { duration: 1 } as AudioBuffer,
            ...playbacks[0]!,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        const fadeNodeRamps = calls.filter((call) => call.op === 'linear');
        expect(fadeNodeRamps).toEqual([]);
    });

    it('still schedules user fadeInBeats and fadeOutBeats when skipMicroFade flags are true', () => {
        const playbacks = project(
            makeClip({ skipMicroFadeIn: true, skipMicroFadeOut: true, fadeInBeats: 0.5, fadeOutBeats: 0.5 })
        );
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: 0.25 });
        expect(playbacks[0]?.fadeOut).toEqual({ userStartSec: 0.75 });
    });

    it('still emits 3 ms micro-fades on an unflagged clip', () => {
        const playbacks = project(makeClip());
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: undefined });
        expect(playbacks[0]?.fadeOut).toEqual({ userStartSec: undefined });
    });

    it('does not add cutAfterSec when skipMicroFadeOut is true and playback ends at regionEndSeconds', () => {
        const playbacks = project(makeClip({ startBeat: 0, endBeat: 2, skipMicroFadeOut: true }), {
            regionEndSeconds: 1,
            durationSeconds: 1,
        });
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.cutAfterSec).toBeUndefined();
    });

    it('still adds cutAfterSec when skipMicroFadeOut is true and playback runs past regionEndSeconds', () => {
        const playbacks = project(makeClip({ startBeat: 0, endBeat: 4, skipMicroFadeOut: true }), {
            regionEndSeconds: 1,
            durationSeconds: 1,
        });
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.cutAfterSec).toBeCloseTo(1, 6);
    });

    it('still adds cutAfterSec when an earlier loop pass stops open at regionEndSeconds even with skipMicroFadeOut', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 4,
                loopEnabled: true,
                loopLength: 2,
                skipMicroFadeOut: true,
            }),
            {
                regionEndSeconds: 1,
                durationSeconds: 1,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.cutAfterSec).toBeCloseTo(1, 6);
    });

    it('suppresses edge micro-fade-in and carries partial fadeOut endpoints', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 2,
                fadeOutBeats: 2,
                fadeOutStartGain: 0.5,
            })
        );
        expect(playbacks[0]?.fadeIn).toBeUndefined();
        expect(playbacks[0]?.fadeOut).toEqual({ userStartSec: 0, startGain: 0.5 });
    });

    it('suppresses edge micro-fade-out and cutAfterSec at regionEnd when fadeInEndGain < 1', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 2,
                fadeInBeats: 2,
                fadeInEndGain: 0.5,
            }),
            {
                regionEndSeconds: 1,
                durationSeconds: 1,
            }
        );
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: 1, endGain: 0.5 });
        expect(playbacks[0]?.fadeOut).toBeUndefined();
        expect(playbacks[0]?.cutAfterSec).toBeUndefined();
    });

    it('interpolates a partial fade-in when regionStartBeat trims mid-fade-in', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 4,
                fadeInBeats: 4,
                fadeInStartGain: 0.2,
                fadeInEndGain: 0.8,
            }),
            {
                regionStartBeat: 2,
                regionStartSec: 1,
                durationSeconds: 1,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: 1, startGain: 0.5, endGain: 0.8 });
    });

    it('interpolates an uncut clip fade-in when regionStartBeat trims mid-fade-in', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 10,
                fadeInBeats: 4,
            }),
            {
                regionStartBeat: 2,
                regionStartSec: 1,
                durationSeconds: 3,
                regionEndSeconds: 3,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: 1, startGain: 0.5, endGain: 1 });
    });

    it('interpolates an uncut half-clamped fade-out when regionStartBeat trims mid-fade-out', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 10,
                fadeOutBeats: 6,
            }),
            {
                regionStartBeat: 6,
                regionStartSec: 3,
                durationSeconds: 1.5,
                regionEndSeconds: 1.5,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.fadeOut).toEqual({ userStartSec: 0, startGain: 0.8, endGain: 0 });
        expect(playbacks[0]?.cutAfterSec).toBeCloseTo(1.5, 10);

        const { context, calls, destinationNode } = recordGainCalls();
        scheduleOfflineClipSource({
            context,
            destinationNode,
            buffer: { duration: 10 } as AudioBuffer,
            ...playbacks[0]!,
            microFadeSeconds: MICRO_FADE_SECONDS,
        });
        const fadeNodeCalls = calls.filter((call) => call.node === 0);
        expect(fadeNodeCalls).toEqual([
            { node: 0, op: 'set', gain: 0.8, time: 0 },
            { node: 0, op: 'linear', gain: 0, time: 2 },
        ]);
    });

    it('keeps the head micro-fade-in on iteration 0 of a multi-iteration looped clip with partial fadeOut', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 8,
                loopEnabled: true,
                loopLength: 4,
                fadeInBeats: 0,
                fadeOutBeats: 4,
                fadeOutStartGain: 0.5,
            })
        );
        expect(playbacks).toHaveLength(2);
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: undefined });
        expect(playbacks[1]?.fadeOut).toEqual({ userStartSec: 2, startGain: 0.5 });
    });

    it('keeps edge micro-fades when a partial fade does not span the full clip', () => {
        const fadeOutOnly = project(
            makeClip({
                startBeat: 0,
                endBeat: 8,
                fadeInBeats: 0,
                fadeOutBeats: 2,
                fadeOutStartGain: 0.5,
            })
        );
        expect(fadeOutOnly[0]?.fadeIn).toEqual({ userEndSec: undefined });

        const fadeInOnly = project(
            makeClip({
                startBeat: 0,
                endBeat: 8,
                fadeInBeats: 2,
                fadeInEndGain: 0.5,
                fadeOutBeats: 0,
            })
        );
        expect(fadeInOnly[0]?.fadeOut).toEqual({ userStartSec: undefined });
    });

    it('holds the partial fade-in endGain plateau when regionStartBeat trims past the fade-in end', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 10,
                fadeInBeats: 4,
                fadeInEndGain: 0.5,
                fadeOutBeats: 0,
            }),
            {
                regionStartBeat: 6,
                regionStartSec: 3,
                durationSeconds: 2,
                regionEndSeconds: 2,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.fadeIn).toEqual({ userEndSec: 0, startGain: 0.5, endGain: 0.5 });
    });

    it('interpolates clamped overlapping partial fade-out start gain when regionStartBeat trims to the fade-in end', () => {
        const playbacks = project(
            makeClip({
                startBeat: 0,
                endBeat: 4,
                fadeInBeats: 3,
                fadeInEndGain: 0.5,
                fadeOutBeats: 2,
            }),
            {
                regionStartBeat: 3,
                regionStartSec: 1.5,
                durationSeconds: 0.5,
                regionEndSeconds: 0.5,
            }
        );
        expect(playbacks).toHaveLength(1);
        expect(playbacks[0]?.fadeOut).toEqual({ userStartSec: 0, startGain: 0.5, endGain: 0 });
    });
});
