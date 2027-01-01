import { describe, it, expect, vi, beforeEach } from 'vitest';

import { getCurrentTime, scheduleClick } from '#/modules/AudioEngine/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { resetMetronomeBeat } from '../resetMetronomeBeat';
import { scheduleMetronome } from '../scheduleMetronome';

type MutableStore = { value: { changes: unknown[] } | null };

const { tempoMapStore, timeSignatureMapStore } = vi.hoisted(
    (): { tempoMapStore: MutableStore; timeSignatureMapStore: MutableStore } => ({
        tempoMapStore: { value: { changes: [] } },
        timeSignatureMapStore: { value: { changes: [] } },
    })
);

vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore }));
vi.mock('../../../stores/timeSignatureMapStore', () => ({ timeSignatureMapStore }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCurrentTime: vi.fn(() => 0),
    scheduleClick: vi.fn(),
}));
// `TempoMap` and `TimeSignatureMap` are deliberately NOT stubbed. Both are pure
// leaves with their own specs, and the defects these tests pin are precisely
// about which quantity the metronome asks them for — a stub returning one flat
// tempo or one flat meter would answer the question the module gets wrong.

// getCurrentTime is mocked above; individual tests drive the audio clock through it.
const mockGetCurrentTime = vi.mocked(getCurrentTime);
const mockScheduleClick = vi.mocked(scheduleClick);

const metronomeOn = { ...defaultTransportState, metronomeEnabled: true };

describe('scheduleMetronome', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        tempoMapStore.value = { changes: [] };
        timeSignatureMapStore.value = { changes: [] };
        mockGetCurrentTime.mockReturnValue(0);
        // A reset far in the future prunes any dedup entries left by a prior test
        // (entries with a click time below now-epsilon are dropped) without relying
        // on cross-test module state. The reset itself only touches metronomeSchedulingState.lastBeat.
        mockGetCurrentTime.mockReturnValue(1e6);
        scheduleMetronome(0, -1, 0, metronomeOn); // no beats in range; prunes stale entries
        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);
    });

    it('does not schedule clicks when the metronome is off', () => {
        scheduleMetronome(0, 4, 0, { ...defaultTransportState, metronomeEnabled: false });

        expect(scheduleClick).not.toHaveBeenCalled();
    });

    it.each([undefined, 20])('clicks a fractional seam in a short window with anchor %s', (anchor) => {
        timeSignatureMapStore.value = {
            changes: [{ id: 'fractional', beat: 5.5, numerator: 3, denominator: 4 }],
        };
        mockGetCurrentTime.mockReturnValue(10);
        const transport = { ...metronomeOn, tempo: 120, metronomeVolume: 0.37 };
        const origin = anchor ?? 10;

        scheduleMetronome(5.4, 5.6, 5.4, transport, anchor);

        expect(mockScheduleClick).toHaveBeenCalledTimes(1);
        expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo(origin + 0.05, 8), true, 0.37);
        scheduleMetronome(5.6, 5.8, 5.4, transport, anchor);
        expect(mockScheduleClick).toHaveBeenCalledTimes(1);
        scheduleMetronome(6.4, 6.6, 5.4, transport, anchor);
        expect(mockScheduleClick).toHaveBeenCalledTimes(2);
        expect(mockScheduleClick).toHaveBeenNthCalledWith(2, expect.closeTo(origin + 0.55, 8), false, 0.37);
    });

    it('schedules one click per integer beat in the look-ahead window', () => {
        scheduleMetronome(0.5, 4.2, 0, metronomeOn);

        // beats 1,2,3,4 — beat 0 is below ceil(0.5)=1
        expect(mockScheduleClick).toHaveBeenCalledTimes(4);
    });

    it('does not re-fire a click at the same audio instant after a loop-wrap (regression: §B fix 2)', () => {
        // Pre-wrap tick: clock at 0, playhead ~3.9, look-ahead to 4.1 schedules beat 4
        // at time 0 + (4 - 3.9)/(120/60) = 0.05.
        mockGetCurrentTime.mockReturnValue(0);
        scheduleMetronome(3.75, 4.1, 3.9, metronomeOn);

        const preWrapCalls = mockScheduleClick.mock.calls.length;
        expect(preWrapCalls).toBe(1);
        expect(mockScheduleClick.mock.calls[0]![0]).toBeCloseTo(0.05, 6);

        // Wrap: the audio clock has advanced 0.05s to the loop boundary; the playhead
        // wraps to loopStart 0. resetMetronomeBeat(0) re-enables beat 0, whose time is
        // 0.05 + (0 - 0)/(120/60) = 0.05 — the SAME instant as the pre-wrap beat 4.
        mockGetCurrentTime.mockReturnValue(0.05);
        resetMetronomeBeat(0);
        scheduleMetronome(-0.0001, 0.2, 0, metronomeOn);

        // The coincident beat-0 click must be suppressed: still exactly one click total.
        expect(mockScheduleClick).toHaveBeenCalledTimes(preWrapCalls);
    });

    it('still fires the next loop iteration downbeat at a later instant', () => {
        // Beat 4 at clock 0 -> time 0.05.
        mockGetCurrentTime.mockReturnValue(0);
        scheduleMetronome(3.75, 4.1, 3.9, metronomeOn);
        expect(mockScheduleClick).toHaveBeenCalledTimes(1);

        // A later beat 0 whose resolved time is genuinely different (clock 2.0) must
        // sound — the dedup keys on the instant, not the beat number.
        mockGetCurrentTime.mockReturnValue(2.0);
        resetMetronomeBeat(0);
        scheduleMetronome(-0.0001, 0.2, 0, metronomeOn);
        expect(mockScheduleClick).toHaveBeenCalledTimes(2);
        expect(mockScheduleClick.mock.calls[1]![0]).toBeCloseTo(2.0, 6);
    });

    it('skips beats already scheduled on a prior tick (the lastBeat dedup continue)', () => {
        // First call advances lastBeat through beats 1..4.
        mockGetCurrentTime.mockReturnValue(0);
        scheduleMetronome(0.5, 4.2, 0, metronomeOn);
        const firstRun = mockScheduleClick.mock.calls.length;
        expect(firstRun).toBe(4);

        // A second overlapping call covering beats 3..6 must NOT re-fire beats 3 and 4
        // (they are <= lastBeat) — only the genuinely-new beats 5 and 6 sound.
        scheduleMetronome(2.5, 6.2, 0, metronomeOn);
        expect(mockScheduleClick.mock.calls.length).toBe(firstRun + 2);
        // With a 4-beat meter, accents fall on beats divisible by 4 (0, 4, 8...).
        // Beats 5 and 6 are both non-accent.
        expect(mockScheduleClick.mock.calls[firstRun]![1]).toBe(false);
        expect(mockScheduleClick.mock.calls[firstRun + 1]![1]).toBe(false);
    });

    it('integrates the tempo map across the window instead of using one flat tempo', () => {
        // 120 BPM from beat 0, doubling to 240 at beat 2. The playhead sits at
        // beat 0, so each click's offset spans both tempo segments.
        tempoMapStore.value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 2, tempo: 240, curve: 'instant' },
            ],
        };
        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);

        scheduleMetronome(0.5, 4.2, 0, metronomeOn);

        const times = mockScheduleClick.mock.calls.map((call) => call[0]);
        expect(times).toHaveLength(4);
        // beat 1: 1 beat at 120 = 0.5 s.
        expect(times[0]).toBeCloseTo(0.5, 9);
        // beat 2: 2 beats at 120 = 1.0 s. Reading the tempo *at* beat 2 (240) and
        // applying it back to the playhead gave 0.5 s — half a beat early.
        expect(times[1]).toBeCloseTo(1.0, 9);
        // beat 3: 1.0 s + 1 beat at 240 = 1.25 s (the flat reading gave 0.75 s).
        expect(times[2]).toBeCloseTo(1.25, 9);
        // beat 4: 1.0 s + 2 beats at 240 = 1.5 s (the flat reading gave 1.0 s).
        expect(times[3]).toBeCloseTo(1.5, 9);
    });

    it('accents the bar line the meter map implies, not a fixed modulo of the numerator', () => {
        // 3/4 from the origin, switching to 4/4 at beat 6. Real bar lines are the
        // quarter-note beats 0, 3, 6, 10. `beat % numerator === 0` instead accents
        // 0, 3 (by luck), then 8 and 12 — never 6 or 10.
        timeSignatureMapStore.value = {
            changes: [
                { id: 'a', beat: 0, numerator: 3, denominator: 4 },
                { id: 'b', beat: 6, numerator: 4, denominator: 4 },
            ],
        };
        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);

        scheduleMetronome(-0.0001, 13.5, 0, metronomeOn);

        const accentedBeats = mockScheduleClick.mock.calls
            .map((call, index) => ({ beat: index, accent: call[1] }))
            .filter((entry) => entry.accent)
            .map((entry) => entry.beat);
        expect(mockScheduleClick).toHaveBeenCalledTimes(14); // beats 0..13
        expect(accentedBeats).toEqual([0, 3, 6, 10]);
    });

    it('accents on the bar length a non-quarter denominator implies', () => {
        // 6/8 with no map changes: a bar is 6 eighths = 3 quarter notes, so bar
        // lines fall on quarter-note beats 0, 3, 6, 9. Treating the numerator as
        // a count of quarter notes accented 0, 6 and 12 instead.
        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);

        scheduleMetronome(-0.0001, 9.5, 0, {
            ...metronomeOn,
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
        });

        // The pulse is the eighth, so clicks land every 0.5 quarter notes. At the
        // default 120 BPM with an empty tempo map a quarter note is 0.5 s, so a
        // click's time in seconds is its beat halved.
        const accentedBeats = mockScheduleClick.mock.calls.filter((call) => call[1]).map((call) => call[0] * 2);
        expect(accentedBeats).toEqual([0, 3, 6, 9]);
    });

    it('clicks the meter beat in 6/8, at the same rate its own count-in pulses', () => {
        // toggleRecording sizes a count-in beat as (60 / tempo) * (4 / denominator):
        // 0.25 s in 6/8 at 120 BPM. The running click has to keep that pulse — a
        // whole-quarter step halved the rate the instant recording began.
        const countInBeatSeconds = (60 / 120) * (4 / 8);
        expect(countInBeatSeconds).toBe(0.25);

        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);

        scheduleMetronome(-0.0001, 3, 0, {
            ...metronomeOn,
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
        });

        const times = mockScheduleClick.mock.calls.map((call) => call[0]);
        expect(times).toHaveLength(7); // beats 0, 0.5, 1, 1.5, 2, 2.5, 3
        for (let index = 1; index < times.length; index++) {
            expect(times[index]! - times[index - 1]!).toBeCloseTo(countInBeatSeconds, 9);
        }
    });

    it('accents every 7/8 bar, not every other one', () => {
        // A 7/8 bar is 3.5 quarter notes. Stepping whole quarters never lands on
        // 3.5 or 10.5, so those bar lines went by unaccented and the click fell
        // off the beat entirely — the same failure in 5/8 and 5/16.
        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);

        scheduleMetronome(-0.0001, 11, 0, {
            ...metronomeOn,
            timeSignatureNumerator: 7,
            timeSignatureDenominator: 8,
        });

        const accentedBeats = mockScheduleClick.mock.calls.filter((call) => call[1]).map((call) => call[0] * 2);
        expect(accentedBeats).toEqual([0, 3.5, 7, 10.5]);
    });

    it('schedules clicks when the time-sig and tempo stores are null (fallback paths)', () => {
        // Both stores can be null before initial load. The `?? []` fallbacks must
        // yield empty change lists so the map queries fall back to the transport's
        // flat meter/tempo — clicks still schedule.
        tempoMapStore.value = null;
        timeSignatureMapStore.value = null;
        mockGetCurrentTime.mockReturnValue(0);
        resetMetronomeBeat(0);

        scheduleMetronome(0.5, 2.2, 0, metronomeOn);

        // beats 1, 2 — both fire despite null stores.
        expect(mockScheduleClick).toHaveBeenCalledTimes(2);
    });

    describe('loop end fence', () => {
        const loopOn = { ...metronomeOn, isLooping: true, loopStart: 1, loopEnd: 4 };

        it.each([undefined, 20])('leaves the click at exact loopEnd to the incoming pass with anchor %s', (anchor) => {
            const origin = anchor ?? 0;

            scheduleMetronome(2.75, 4.1, 2.9, loopOn, anchor);

            // Beat 3 is the dying pass's last click; beat 4 is the incoming
            // pass's loopStart instant and must not be claimed here.
            expect(mockScheduleClick).toHaveBeenCalledTimes(1);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo(origin + 0.05, 8), false, 0.5);

            // The fenced beat moved neither `lastBeat` nor the time key: the
            // incoming pass, re-opened at loopStart and anchored so beat 1
            // lands on the instant beat 4 would have, still clicks there.
            resetMetronomeBeat(1);
            scheduleMetronome(1, 1.2, 1 - 0.55 * 2, loopOn, anchor);
            expect(mockScheduleClick).toHaveBeenCalledTimes(2);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(2, expect.closeTo(origin + 0.55, 8), false, 0.5);
        });

        it.each([undefined, 20])('leaves an off-grid incoming seam silent with anchor %s', (anchor) => {
            timeSignatureMapStore.value = {
                changes: [{ id: 'meter', beat: 0.36, numerator: 3, denominator: 4 }],
            };
            const loop = { ...loopOn, loopStart: 0.5, loopEnd: 1.36 };

            scheduleMetronome(1.3, loop.loopEnd, 1.3, loop, anchor);
            resetMetronomeBeat(loop.loopStart);
            scheduleMetronome(loop.loopStart, 0.58, 0.44, loop, anchor);

            expect(mockScheduleClick).not.toHaveBeenCalled();
        });

        it.each([undefined, 20])('excludes a generated beat equal to loopEnd with anchor %s', (anchor) => {
            timeSignatureMapStore.value = {
                changes: [{ id: 'meter', beat: 1.002, numerator: 3, denominator: 4 }],
            };
            const loop = { ...loopOn, loopEnd: 8.002 };

            scheduleMetronome(7.99, loop.loopEnd, 7.99, loop, anchor);

            expect(mockScheduleClick).not.toHaveBeenCalled();
        });

        it.each([undefined, 20])('still clicks a beat just below loopEnd with anchor %s', (anchor) => {
            // The next double above 3: beat 3 is strictly inside the pass.
            const loopEnd = 3 + 2 ** -51;
            expect(loopEnd).toBeGreaterThan(3);

            scheduleMetronome(2.75, 3.1, 2.9, { ...loopOn, loopEnd }, anchor);

            expect(mockScheduleClick).toHaveBeenCalledTimes(1);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo((anchor ?? 0) + 0.05, 8), false, 0.5);
        });

        it.each([undefined, 20])(
            'keeps a fractional-grid click one representable beat inside the loop with anchor %s',
            (anchor) => {
                timeSignatureMapStore.value = {
                    changes: [{ id: 'meter', beat: 1.002, numerator: 3, denominator: 4 }],
                };
                const loop = { ...loopOn, loopEnd: 3.0020000000000002 };

                scheduleMetronome(2.99, loop.loopEnd, 2.99, loop, anchor);

                expect(mockScheduleClick).toHaveBeenCalledExactlyOnceWith(
                    expect.closeTo((anchor ?? 0) + 0.006, 9),
                    false,
                    0.5
                );
            }
        );

        it.each([undefined, 20])('includes the endpoint when looping is off with anchor %s', (anchor) => {
            scheduleMetronome(3.75, 4.1, 3.9, { ...loopOn, isLooping: false }, anchor);

            expect(mockScheduleClick).toHaveBeenCalledTimes(1);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo((anchor ?? 0) + 0.05, 8), true, 0.5);
        });

        it.each([undefined, 20])('includes the endpoint for an empty loop region with anchor %s', (anchor) => {
            scheduleMetronome(3.75, 4.1, 3.9, { ...loopOn, loopStart: 4, loopEnd: 4 }, anchor);

            expect(mockScheduleClick).toHaveBeenCalledTimes(1);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo((anchor ?? 0) + 0.05, 8), true, 0.5);
        });

        it.each([undefined, 20])('plays straight through from an anchor at loopEnd with anchor %s', (anchor) => {
            const origin = anchor ?? 0;

            scheduleMetronome(3.9, 5.1, 4, loopOn, anchor);

            expect(mockScheduleClick).toHaveBeenCalledTimes(2);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo(origin, 8), true, 0.5);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(2, expect.closeTo(origin + 0.5, 8), false, 0.5);
        });

        it.each([undefined, 20])('plays straight through from an anchor past loopEnd with anchor %s', (anchor) => {
            scheduleMetronome(4.4, 6.1, 4.5, loopOn, anchor);

            expect(mockScheduleClick).toHaveBeenCalledTimes(2);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(1, expect.closeTo((anchor ?? 0) + 0.25, 8), false, 0.5);
            expect(mockScheduleClick).toHaveBeenNthCalledWith(2, expect.closeTo((anchor ?? 0) + 0.75, 8), false, 0.5);
        });
    });
});
