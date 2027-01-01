import { describe, expect, it, vi } from 'vitest';

import { clampClipFadeInDurationSeconds, clampClipFadeOutStartSeconds } from '#/utils/clipFadeScheduleClamp';

import { projectNativeClipFade } from '../projectNativeClipFade';
import { scheduleOfflineClipSource, type ScheduleOfflineClipSourceInput } from '../scheduleOfflineClipSource';

type FadeInput = Pick<ScheduleOfflineClipSourceInput, 'fadeIn' | 'fadeOut'>;

function makeFadeRecordingContext() {
    const gain = {
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
    };
    const source = {
        buffer: null,
        playbackRate: { value: 1 },
        connect: vi.fn(),
        start: vi.fn(),
    };
    const gainNode = {
        gain,
        connect: vi.fn(),
    };
    const context = {
        createBufferSource: vi.fn(() => source),
        createGain: vi.fn(() => gainNode),
    } as unknown as BaseAudioContext;

    return { context, gain };
}

function scheduleFades(fades: FadeInput) {
    const { context, gain } = makeFadeRecordingContext();

    scheduleOfflineClipSource({
        context,
        destinationNode: {} as AudioNode,
        buffer: {} as AudioBuffer,
        startSec: 2,
        bufferOffsetSec: 0,
        playDuration: 4,
        playbackRate: 1,
        clipGainValue: 0.8,
        microFadeSeconds: 0.1,
        ...fades,
    });

    return gain;
}

describe('scheduleOfflineClipSource', () => {
    it('holds a short user fade-out to the anti-click floor', () => {
        const gain = scheduleFades({ fadeOut: { userStartSec: 5.95 } });

        expect(gain.setValueAtTime).toHaveBeenCalledWith(0.8, 5.9);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
    });

    it('preserves a user fade-out longer than the anti-click floor', () => {
        const gain = scheduleFades({ fadeOut: { userStartSec: 5.5 } });

        expect(gain.setValueAtTime).toHaveBeenCalledWith(0.8, 5.5);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
    });

    it('half-caps user fade-out after the micro-fade floor on short clips', () => {
        const { context, gain } = makeFadeRecordingContext();
        const startSec = 0;
        const playDuration = 0.004;
        const microFadeSeconds = 0.003;

        scheduleOfflineClipSource({
            context,
            destinationNode: {} as AudioNode,
            buffer: {} as AudioBuffer,
            startSec,
            bufferOffsetSec: 0,
            playDuration,
            playbackRate: 1,
            clipGainValue: 0.8,
            microFadeSeconds,
            fadeOut: { userStartSec: 0.0035 },
        });

        expect(gain.setValueAtTime).toHaveBeenCalledWith(0.8, 0.002);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 0.004);
    });

    it('applies the anti-click fade-out when there is no user fade', () => {
        const gain = scheduleFades({ fadeOut: {} });

        expect(gain.setValueAtTime).toHaveBeenCalledWith(0.8, 5.9);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
    });

    it('holds a short user fade-in to the anti-click floor', () => {
        const gain = scheduleFades({ fadeIn: { userEndSec: 2.05 } });

        expect(gain.setValueAtTime).toHaveBeenCalledWith(0, 2);
        expect(gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.8, 2.1);
    });
});

type FakeGain = {
    gain: {
        setValueAtTime: ReturnType<typeof vi.fn>;
        linearRampToValueAtTime: ReturnType<typeof vi.fn>;
        exponentialRampToValueAtTime: ReturnType<typeof vi.fn>;
    };
    connect: ReturnType<typeof vi.fn>;
};

function makeRecordingContext(): { context: BaseAudioContext; gains: FakeGain[] } {
    const gains: FakeGain[] = [];
    const context = {
        createBufferSource: vi.fn(() => ({
            buffer: null,
            playbackRate: { value: 1 },
            connect: vi.fn(),
            start: vi.fn(),
        })),
        createGain: vi.fn(() => {
            const gain: FakeGain = {
                gain: {
                    setValueAtTime: vi.fn(),
                    linearRampToValueAtTime: vi.fn(),
                    exponentialRampToValueAtTime: vi.fn(),
                },
                connect: vi.fn(),
            };
            gains.push(gain);
            return gain;
        }),
    } as unknown as BaseAudioContext;
    return { context, gains };
}

describe('scheduleOfflineClipSource — shared half-duration fade clamp', () => {
    /// Companion to Transport `scheduleAudioClips` "#2867": the same 2-beat
    /// clip with a 1.6-beat fade-in, driven through the offline scheduler.
    /// Live and offline must land the plateau at this same instant.
    it('reaches the fade-in plateau at the same instant live does when the fade exceeds half the clip', () => {
        const { context, gains } = makeRecordingContext();
        const startSec = 4;
        const playDuration = 1;
        const requestedFadeInSeconds = 1.6 / 2;
        const microFadeSeconds = 0.003;

        scheduleOfflineClipSource({
            context,
            destinationNode: { connect: vi.fn() } as unknown as AudioNode,
            buffer: { duration: 100 } as AudioBuffer,
            startSec,
            bufferOffsetSec: 0,
            playDuration,
            playbackRate: 1,
            clipGainValue: 1,
            fadeIn: { userEndSec: startSec + requestedFadeInSeconds },
            microFadeSeconds,
        });

        const plateauSeconds =
            startSec + clampClipFadeInDurationSeconds(requestedFadeInSeconds, playDuration, microFadeSeconds);
        expect(plateauSeconds).toBe(startSec + playDuration * 0.5);
        expect(gains[0]!.gain.setValueAtTime).toHaveBeenCalledWith(0, startSec);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, plateauSeconds);
        expect(gains[0]!.gain.linearRampToValueAtTime).not.toHaveBeenCalledWith(1, startSec + requestedFadeInSeconds);
    });

    /// Companion to Transport `scheduleAudioClips` fade-out "#2867": the
    /// same 2-beat clip with a 1.6-beat fade-out. Unhooking
    /// `clampClipFadeOutStartSeconds` starts the ramp at 4.2 s, the
    /// unclamped earlier instant, instead of holding the plateau to 4.5 s.
    it('holds the fade-out plateau until the midpoint when the fade-out exceeds half the clip', () => {
        const { context, gains } = makeRecordingContext();
        const startSec = 4;
        const playDuration = 1;
        const unclampedFadeOutStartSeconds = startSec + 0.2;
        const microFadeSeconds = 0.003;

        scheduleOfflineClipSource({
            context,
            destinationNode: { connect: vi.fn() } as unknown as AudioNode,
            buffer: { duration: 100 } as AudioBuffer,
            startSec,
            bufferOffsetSec: 0,
            playDuration,
            playbackRate: 1,
            clipGainValue: 1,
            fadeOut: { userStartSec: unclampedFadeOutStartSeconds },
            microFadeSeconds,
        });

        const clampedFadeOutStartSeconds = clampClipFadeOutStartSeconds(
            unclampedFadeOutStartSeconds,
            startSec,
            playDuration
        );
        expect(clampedFadeOutStartSeconds).toBe(startSec + playDuration * 0.5);
        expect(gains[0]!.gain.setValueAtTime).toHaveBeenCalledWith(1, clampedFadeOutStartSeconds);
        expect(gains[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, startSec + playDuration);
        expect(gains[0]!.gain.setValueAtTime).not.toHaveBeenCalledWith(1, unclampedFadeOutStartSeconds);
    });

    it('sets the fade-out no earlier than the fade-in ramp ends when both fades fill half the clip', () => {
        const { context, gains } = makeRecordingContext();
        const startSec = 274 / 48_000;
        const playDuration = 4_862 / 48_000;

        scheduleOfflineClipSource({
            context,
            destinationNode: { connect: vi.fn() } as unknown as AudioNode,
            buffer: {} as AudioBuffer,
            startSec,
            bufferOffsetSec: 0,
            playDuration,
            playbackRate: 1,
            clipGainValue: 0.8,
            fadeIn: { userEndSec: startSec + playDuration },
            fadeOut: { userStartSec: startSec },
            microFadeSeconds: 0.003,
        });

        const fadeInRampEnd: number = gains[0]!.gain.linearRampToValueAtTime.mock.calls[0]![1];
        const fadeOutSetTime: number = gains[0]!.gain.setValueAtTime.mock.calls.at(-1)![1];
        expect(fadeOutSetTime).toBeGreaterThanOrEqual(fadeInRampEnd);
    });
});

/** Beats 0-16 at 120 BPM: 8 s of clip with drawn 4 s fades at each end, as the projection states it. */
const FADED_PLAYBACK = {
    startSec: 0,
    bufferOffsetSec: 0,
    playDuration: 8,
    playbackRate: 1,
    clipGainValue: 0.8,
    fadeIn: { userEndSec: 4 },
    fadeOut: { userStartSec: 4 },
    envelope: [
        { timeSec: 0, gain: 1 },
        { timeSec: 8, gain: 0.5 },
    ],
} satisfies Partial<ScheduleOfflineClipSourceInput>;

function scheduleRecorded(overrides: Partial<ScheduleOfflineClipSourceInput>) {
    const { context, gains } = makeRecordingContext();
    const source = scheduleOfflineClipSource({
        context,
        destinationNode: { connect: vi.fn() } as unknown as AudioNode,
        buffer: {} as AudioBuffer,
        ...FADED_PLAYBACK,
        microFadeSeconds: 0.003,
        ...overrides,
    });
    // Created in this order: the fade node, then the envelope node.
    const fadeNode = gains[0]!;
    const envelopeNode = gains[1]!;
    const afterFadeNode: FakeGain = fadeNode.connect.mock.calls[0]![0];
    return { source, gains, envelopeNode, fadeNode, afterFadeNode };
}

function automationOf(node: FakeGain) {
    return { set: node.gain.setValueAtTime.mock.calls, ramp: node.gain.linearRampToValueAtTime.mock.calls };
}

describe('scheduleOfflineClipSource crossing fade programme', () => {
    it('keeps a partial crossing attack ahead of an overlapping contained release', () => {
        const { fadeNode } = scheduleRecorded({
            startSec: 4,
            playDuration: 2,
            clipGainValue: 1,
            fadeIn: undefined,
            fadeOut: { userStartSec: 3.5, startGain: 0.9, endGain: 0.1 },
            crossingFades: {
                fadeIn: { startTime: 3, endTime: 5, startGain: 0.2, endGain: 0.8 },
                partial: true,
                isLastSegment: true,
            },
        });
        expect(automationOf(fadeNode).set).toEqual([
            [expect.closeTo(0.5, 10), 4],
            [expect.closeTo(0.42, 10), 5],
        ]);
        expect(automationOf(fadeNode).ramp).toEqual([
            [0.8, 5],
            [0.1, 6],
        ]);
    });

    it('ends at the authored endpoint only for the real final segment within tolerance', () => {
        const crossing = { fadeOut: { startTime: 4, endTime: 6, startGain: 1, endGain: 0 }, partial: false };
        const final = scheduleRecorded({
            startSec: 4,
            playDuration: 2 - 5e-10,
            fadeIn: undefined,
            fadeOut: undefined,
            crossingFades: { ...crossing, isLastSegment: true },
        });
        expect(automationOf(final.fadeNode).ramp.at(-1)).toEqual([0, 6]);

        const earlier = scheduleRecorded({
            startSec: 4,
            playDuration: 2 - 5e-10,
            fadeIn: undefined,
            fadeOut: undefined,
            crossingFades: { ...crossing, isLastSegment: false },
        });
        expect(automationOf(earlier.fadeNode).ramp.at(-1)![1]).toBeLessThan(6);
        expect(automationOf(earlier.fadeNode).ramp.at(-1)![0]).toBeGreaterThan(0);

        const short = scheduleRecorded({
            startSec: 4,
            playDuration: 1.5,
            fadeIn: undefined,
            fadeOut: undefined,
            crossingFades: { ...crossing, isLastSegment: true },
        });
        expect(automationOf(short.fadeNode).ramp.at(-1)).toEqual([0.2, 5.5]);
    });

    it('keeps the crossing attack plateau once through the true-tail microfade', () => {
        const { fadeNode } = scheduleRecorded({
            startSec: 4,
            playDuration: 2,
            clipGainValue: 1,
            fadeIn: undefined,
            fadeOut: {},
            crossingFades: {
                fadeIn: { startTime: 3, endTime: 5, startGain: 0.2, endGain: 0.5 },
                partial: true,
                isLastSegment: true,
            },
        });
        expect(automationOf(fadeNode).set.at(-1)).toEqual([0.5, 5.997]);
        expect(automationOf(fadeNode).ramp.at(-1)).toEqual([0, 6]);
    });

    it('preserves trimmed contained startGain beside a crossing opposite edge even when partial is false', () => {
        const trimmedAttack = scheduleRecorded({
            startSec: 4,
            playDuration: 2,
            clipGainValue: 1,
            fadeIn: { userEndSec: 5, startGain: 0.25, endGain: 1 },
            fadeOut: undefined,
            crossingFades: {
                fadeOut: { startTime: 5.5, endTime: 7, startGain: 1, endGain: 0 },
                partial: false,
                isLastSegment: false,
            },
        });
        expect(automationOf(trimmedAttack.fadeNode).set[0]).toEqual([0.25, 4]);
        expect(automationOf(trimmedAttack.fadeNode).ramp[0]).toEqual([1, 5]);

        const trimmedRelease = scheduleRecorded({
            startSec: 4,
            playDuration: 2,
            clipGainValue: 1,
            fadeIn: undefined,
            fadeOut: { userStartSec: 4.5, startGain: 0.6, endGain: 0 },
            crossingFades: {
                fadeIn: { startTime: 3, endTime: 5, startGain: 0, endGain: 1 },
                partial: false,
                isLastSegment: true,
            },
        });
        expect(automationOf(trimmedRelease.fadeNode).set).toEqual([
            [0.5, 4],
            [0.4, 5],
        ]);
        expect(automationOf(trimmedRelease.fadeNode).ramp).toEqual([
            [1, 5],
            [0, 6],
        ]);
    });
});

describe('scheduleOfflineClipSource — a playback the region end cuts', () => {
    it('ramps the drawn fades of the uncut clip and closes on a node of its own over the last 3 ms', () => {
        const { source, fadeNode, afterFadeNode } = scheduleRecorded({ cutAfterSec: 6 });

        expect(automationOf(fadeNode)).toEqual({
            set: [
                [0.8, 0],
                [0, 0],
                [0.8, 4],
            ],
            ramp: [
                [0.8, 4],
                [0, 8],
            ],
        });
        expect(automationOf(afterFadeNode)).toEqual({ set: [[1, 6 - 0.003]], ramp: [[0, 6]] });
        expect(source.start).toHaveBeenCalledWith(0, 0, 6);
    });

    it.each([
        { where: 'the drawn fade-out', cutAfterSec: 6 },
        { where: 'the drawn fade-in', cutAfterSec: 3 },
        { where: 'the drawn fade-out, near its end', cutAfterSec: 7 },
    ])(
        'schedules fade and envelope automation identical to an uncut call when cut inside $where',
        ({ cutAfterSec }) => {
            const uncut = scheduleRecorded({});
            const cut = scheduleRecorded({ cutAfterSec });

            expect(automationOf(cut.fadeNode)).toEqual(automationOf(uncut.fadeNode));
            expect(automationOf(cut.envelopeNode)).toEqual(automationOf(uncut.envelopeNode));
            expect(cut.envelopeNode.gain.exponentialRampToValueAtTime.mock.calls).toEqual(
                uncut.envelopeNode.gain.exponentialRampToValueAtTime.mock.calls
            );
            expect(uncut.envelopeNode.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.5, 8);
            expect(automationOf(cut.afterFadeNode)).toEqual({
                set: [[1, cutAfterSec - 0.003]],
                ramp: [[0, cutAfterSec]],
            });
        }
    );

    it('closes a clip that has no drawn fades', () => {
        const { afterFadeNode } = scheduleRecorded({
            fadeIn: undefined,
            fadeOut: undefined,
            envelope: undefined,
            startSec: 2,
            cutAfterSec: 1,
        });

        expect(automationOf(afterFadeNode)).toEqual({ set: [[1, 3 - 0.003]], ramp: [[0, 3]] });
    });

    it('holds the closing ramp to the audible window when the cut is shorter than 3 ms', () => {
        const { source, afterFadeNode } = scheduleRecorded({ startSec: 2, cutAfterSec: 0.002 });

        expect(automationOf(afterFadeNode)).toEqual({ set: [[1, 2]], ramp: [[0, 2.002]] });
        expect(source.start).toHaveBeenCalledWith(2, 0, 0.002);
    });

    it('stops the source after the cut length in source seconds at another rate', () => {
        const { source } = scheduleRecorded({ cutAfterSec: 3, playbackRate: 2 });

        expect(source.start).toHaveBeenCalledWith(0, 0, 6);
    });

    it('reaches full level and starts the drawn fade-out where the native command states them', () => {
        const fade = projectNativeClipFade(FADED_PLAYBACK);
        const { fadeNode } = scheduleRecorded({ cutAfterSec: 6 });

        expect(fade).toMatchObject({ fadeIn: { reachesFullAt: 4 }, fadeOut: { beginsAt: 4 } });
        expect(automationOf(fadeNode).ramp).toContainEqual([0.8, fade.fadeIn!.reachesFullAt]);
        expect(automationOf(fadeNode).set).toContainEqual([0.8, fade.fadeOut!.beginsAt]);
    });

    it('adds no node to a playback nothing cuts', () => {
        const uncut = scheduleRecorded({});
        const cut = scheduleRecorded({ cutAfterSec: 6 });

        expect(uncut.gains).toHaveLength(cut.gains.length - 1);
        expect(automationOf(uncut.afterFadeNode)).toEqual({ set: [], ramp: [] });
        expect(uncut.source.start).toHaveBeenCalledWith(0, 0, 8);
    });

    it('starts a partial fade-out piece at startGain * clipGainValue without half-duration clamp', () => {
        const gain = scheduleFades({
            fadeOut: { userStartSec: 2, startGain: 0.5, endGain: 0 },
        });

        expect(gain.setValueAtTime.mock.calls).toEqual([[0.4, 2]]);
        expect(gain.linearRampToValueAtTime.mock.calls).toEqual([[0, 6]]);
    });

    it('interpolates a partial fade-out when region trim enters past userStartSec', () => {
        const { context, gain } = makeFadeRecordingContext();

        scheduleOfflineClipSource({
            context,
            destinationNode: {} as AudioNode,
            buffer: {} as AudioBuffer,
            startSec: 0,
            bufferOffsetSec: 2,
            playDuration: 2,
            playbackRate: 1,
            clipGainValue: 0.8,
            microFadeSeconds: 0.003,
            fadeOut: { userStartSec: -2, startGain: 0.5, endGain: 0 },
        });

        expect(gain.setValueAtTime.mock.calls).toEqual([[0.2, 0]]);
        expect(gain.linearRampToValueAtTime.mock.calls).toEqual([[0, 2]]);
    });

    it('ramps a partial fade-in from startGain to endGain across the full piece when needed', () => {
        const gain = scheduleFades({
            fadeIn: { userEndSec: 6, startGain: 0.2, endGain: 0.6 },
        });

        expect(gain.setValueAtTime.mock.calls).toHaveLength(1);
        expect(gain.setValueAtTime.mock.calls[0]![0]).toBeCloseTo(0.16, 10);
        expect(gain.setValueAtTime.mock.calls[0]![1]).toBe(2);
        expect(gain.linearRampToValueAtTime.mock.calls).toEqual([[0.48, 6]]);
    });

    it('snaps a partial fade-out starting at startSec (+1e-15 overshoot) to exact startSec without a micro-fade-in or frame-0 spike', () => {
        const gainOvershoot = scheduleFades({
            fadeIn: { userEndSec: undefined },
            fadeOut: { userStartSec: 2 + 1e-15, startGain: 1, endGain: 0 },
        });

        expect(gainOvershoot.setValueAtTime.mock.calls).toEqual([[0.8, 2]]);
        expect(gainOvershoot.linearRampToValueAtTime.mock.calls).toEqual([[0, 6]]);

        const gainExact = scheduleFades({
            fadeIn: { userEndSec: undefined },
            fadeOut: { userStartSec: 2, startGain: 1, endGain: 0 },
        });

        expect(gainExact.setValueAtTime.mock.calls).toEqual([[0.8, 2]]);
        expect(gainExact.linearRampToValueAtTime.mock.calls).toEqual([[0, 6]]);
    });

    it('omits colliding trailing micro-fade-out when a partial fade-in ends at endSec with endGain 1', () => {
        const gain = scheduleFades({
            fadeIn: { userEndSec: 6, startGain: 0, endGain: 1 },
            fadeOut: { userStartSec: undefined },
        });

        expect(gain.setValueAtTime.mock.calls).toEqual([[0, 2]]);
        expect(gain.linearRampToValueAtTime.mock.calls).toEqual([[0.8, 6]]);
    });

    it('uses fadeIn.endGain as the trailing micro-fade-out plateau on an extended partial fade-in piece', () => {
        const gain = scheduleFades({
            fadeIn: { userEndSec: 4, startGain: 0, endGain: 0.5 },
            fadeOut: { userStartSec: undefined },
        });

        expect(gain.setValueAtTime.mock.calls).toEqual([
            [0, 2],
            [0.4, 5.9],
        ]);
        expect(gain.linearRampToValueAtTime.mock.calls).toEqual([
            [0.4, 4],
            [0, 6],
        ]);
    });

    it('uses fadeOut.startGain as the head plateau and micro-fade-in target on an extended partial fade-out piece', () => {
        const withMicroFade = scheduleFades({
            fadeIn: { userEndSec: undefined },
            fadeOut: { userStartSec: 4, startGain: 0.5, endGain: 0 },
        });

        expect(withMicroFade.setValueAtTime.mock.calls).toEqual([
            [0, 2],
            [0.4, 4],
        ]);
        expect(withMicroFade.linearRampToValueAtTime.mock.calls).toEqual([
            [0.4, 2.1],
            [0, 6],
        ]);

        const withoutMicroFade = scheduleFades({
            fadeIn: undefined,
            fadeOut: { userStartSec: 4, startGain: 0.5, endGain: 0 },
        });

        expect(withoutMicroFade.setValueAtTime.mock.calls).toEqual([
            [0.4, 2],
            [0.4, 4],
        ]);
        expect(withoutMicroFade.linearRampToValueAtTime.mock.calls).toEqual([[0, 6]]);
    });

    it('interpolates partial fade-in endGain when playDuration is shorter than rawDuration', () => {
        const { context, gain } = makeFadeRecordingContext();

        scheduleOfflineClipSource({
            context,
            destinationNode: {} as AudioNode,
            buffer: {} as AudioBuffer,
            startSec: 2,
            bufferOffsetSec: 0,
            playDuration: 2,
            playbackRate: 1,
            clipGainValue: 1,
            microFadeSeconds: 0.1,
            fadeIn: { userEndSec: 6, startGain: 0.2, endGain: 1 },
        });

        expect(gain.setValueAtTime.mock.calls).toEqual([[0.2, 2]]);
        expect(gain.linearRampToValueAtTime.mock.calls).toHaveLength(1);
        expect(gain.linearRampToValueAtTime.mock.calls[0]![0]).toBeCloseTo(0.6, 10);
        expect(gain.linearRampToValueAtTime.mock.calls[0]![1]).toBe(4);
    });
});
