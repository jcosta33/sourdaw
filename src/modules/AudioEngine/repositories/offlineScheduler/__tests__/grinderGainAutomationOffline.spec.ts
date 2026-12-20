import { describe, it, expect, vi } from 'vitest';

import { type AutomationLane } from '../../../models/AutomationViewTypes';
import { isGrinderAudioParam } from '../../../models/GrinderRuntimeControl';
import { NativeDspDeviceStrategy } from '../../deviceStrategy/NativeDspDeviceStrategy';

import { SHIPPING_GRAIN_SLEW_TICK_SECONDS, scheduleTrackAutomationFixture } from './scheduleTrackAutomationFixture';

const AT_120_BPM_SECONDS_PER_BEAT = 0.5;

/**
 * The lane from issue #8750. At 120 BPM beat 96 is 48 s; the surrounding
 * segments are slow enough that the 10 ms control slew's lag stays under 0.01
 * of the source curve (see `SLEW_TOLERANCE`).
 */
const ISSUE_LANE_POINTS = [
    { beat: 0, value: 2.8, curve: 'linear' as const, tension: 0 },
    { beat: 32, value: 3.4, curve: 'linear' as const, tension: 0 },
    { beat: 96, value: 4.4, curve: 'linear' as const, tension: 0 },
    { beat: 144, value: 2.6, curve: 'linear' as const, tension: 0 },
    { beat: 176, value: 4.8, curve: 'linear' as const, tension: 0 },
    { beat: 224, value: 2.9, curve: 'linear' as const, tension: 0 },
    { beat: 256, value: 2.2, curve: 'linear' as const, tension: 0 },
];

/**
 * The device slew samples the source curve on the shipping 10 ms tick and
 * runs one-pole smoothing. On the steepest segment here (4.8 → 2.6 over 16 s at
 * 120 BPM) the steady-state lag of that filter is below 0.0023, so 0.01 is a
 * two-sided bound that accepts the real slew without accepting a frozen or
 * point-only value.
 */
const SLEW_TOLERANCE = 0.01;

type RecordedParamEvent = { type: 'set' | 'linear'; value: number; timeSeconds: number };

function makeRecordedParam(initialValue: number) {
    const events: RecordedParamEvent[] = [];
    const param = {
        value: initialValue,
        setValueAtTime: vi.fn((value: number, timeSeconds: number) => {
            events.push({ type: 'set', value, timeSeconds });
            return param;
        }),
        linearRampToValueAtTime: vi.fn((value: number, timeSeconds: number) => {
            events.push({ type: 'linear', value, timeSeconds });
            return param;
        }),
    };

    function valueAt(timeSeconds: number): number {
        let value = initialValue;
        let previousTime = 0;
        let previousValue = initialValue;
        for (const event of events) {
            if (event.timeSeconds <= timeSeconds) {
                value = event.value;
                previousTime = event.timeSeconds;
                previousValue = event.value;
                continue;
            }
            if (event.type === 'linear') {
                const span = event.timeSeconds - previousTime;
                const fraction = span > 0 ? (timeSeconds - previousTime) / span : 1;
                return previousValue + (event.value - previousValue) * fraction;
            }
            break;
        }
        return value;
    }

    return { param, events, valueAt };
}

function makeLane(overrides: Partial<AutomationLane>): AutomationLane {
    return {
        id: overrides.id ?? 'lane-1',
        trackId: overrides.trackId ?? 'track-1',
        clipId: overrides.clipId,
        parameterId: overrides.parameterId ?? 'device-1:gain',
        parameterName: overrides.parameterName ?? 'Gain',
        points: overrides.points ?? [],
        enabled: overrides.enabled ?? true,
        minValue: overrides.minValue ?? 0,
        maxValue: overrides.maxValue ?? 10,
    };
}

function makeGrinderStrategy(gain: AudioParam) {
    return new NativeDspDeviceStrategy({
        workletNode: {} as AudioWorkletNode,
        ready: Promise.resolve({}),
        offlineAutomationParam: (name) => (isGrinderAudioParam(name) && name === 'gain' ? gain : null),
    });
}

function scheduleGrinderGain(strategy: NativeDspDeviceStrategy, lane: AutomationLane, durationSeconds = 130): void {
    scheduleTrackAutomationFixture({
        lanes: [lane],
        trackId: 'track-1',
        trackGainNode: { gain: makeRecordedParam(1).param as unknown as AudioParam } as unknown as GainNode,
        trackPanNode: { pan: makeRecordedParam(0).param as unknown as AudioParam } as unknown as StereoPannerNode,
        deviceEntries: [
            {
                deviceId: 'device-1',
                deviceType: 'grinder',
                contributesAudio: true,
                strategy,
            },
        ],
        durationSeconds,
        defaultTempo: 120,
        changes: [],
    });
}

describe('Grinder gain offline automation (#8750)', () => {
    it('schedules the real Grinder gain AudioParam along the issue lane curve', () => {
        const gain = makeRecordedParam(5);
        const gainParam = gain.param as unknown as AudioParam;
        const strategy = makeGrinderStrategy(gainParam);
        expect(strategy.resolveOfflineAutomation('gain')).toEqual({
            kind: 'audioParam',
            targets: [{ audioParam: gainParam, scale: 1, offset: 0 }],
        });
        expect(strategy.resolveOfflineAutomation('bright')).toBeNull();

        scheduleGrinderGain(strategy, makeLane({ points: ISSUE_LANE_POINTS }));

        expect(gain.param.setValueAtTime).toHaveBeenCalled();
        expect(gain.param.linearRampToValueAtTime).toHaveBeenCalled();
        expect(gain.param.setValueAtTime.mock.calls[0]).toEqual([2.8, 0]);
        expect(SHIPPING_GRAIN_SLEW_TICK_SECONDS).toBe(0.01);

        // Beat 96 is the lane point the issue names: 4.4 before the device
        // slew, within the 10 ms tick lag after it.
        const atPeak = gain.valueAt(96 * AT_120_BPM_SECONDS_PER_BEAT);
        expect(Math.abs(atPeak - 4.4)).toBeLessThanOrEqual(SLEW_TOLERANCE);

        // Interior values, not just the stored points: 32→96 (mid 3.9),
        // 96→144 (mid 3.5), and the 144→176 rise (beat 160, 3.7).
        for (const { beat, expected, first, second } of [
            { beat: 64, expected: 3.9, first: 3.4, second: 4.4 },
            { beat: 120, expected: 3.5, first: 4.4, second: 2.6 },
            { beat: 160, expected: 3.7, first: 2.6, second: 4.8 },
        ]) {
            const value = gain.valueAt(beat * AT_120_BPM_SECONDS_PER_BEAT);
            expect(Math.abs(value - expected)).toBeLessThanOrEqual(SLEW_TOLERANCE);
            expect(Math.abs(value - first)).toBeGreaterThan(0.05);
            expect(Math.abs(value - second)).toBeGreaterThan(0.05);
        }
        expect(gain.valueAt(120 * AT_120_BPM_SECONDS_PER_BEAT)).toBeLessThan(
            gain.valueAt(96 * AT_120_BPM_SECONDS_PER_BEAT)
        );
        expect(gain.valueAt(160 * AT_120_BPM_SECONDS_PER_BEAT)).toBeGreaterThan(
            gain.valueAt(144 * AT_120_BPM_SECONDS_PER_BEAT)
        );
    });

    it('holds the first lane point at the render window start instead of the default or stored value', () => {
        // Live's evaluateAutomationLaneAtBeat holds the first lane point before
        // its beat. The seed is that point, not the AudioParam default (5) or
        // the persisted value the static path would otherwise hold (7.25).
        const gain = makeRecordedParam(7.25);
        const strategy = makeGrinderStrategy(gain.param as unknown as AudioParam);
        scheduleGrinderGain(
            strategy,
            makeLane({
                points: [
                    { beat: 32, value: 3.4, curve: 'linear', tension: 0 },
                    { beat: 96, value: 4.4, curve: 'linear', tension: 0 },
                ],
            }),
            60
        );

        expect(gain.param.setValueAtTime.mock.calls[0]).toEqual([3.4, 0]);
        expect(Math.abs(gain.valueAt(0) - 3.4)).toBeLessThanOrEqual(SLEW_TOLERANCE);
        expect(Math.abs(gain.valueAt(16) - 3.4)).toBeLessThanOrEqual(SLEW_TOLERANCE);
        expect(gain.valueAt(0)).not.toBe(7.25);
        expect(gain.valueAt(0)).not.toBe(5);
    });

    it('leaves a disabled or absent lane on the stored static value with no scheduler writes', () => {
        const disabled = makeRecordedParam(7.25);
        scheduleGrinderGain(
            makeGrinderStrategy(disabled.param as unknown as AudioParam),
            makeLane({ points: ISSUE_LANE_POINTS, enabled: false })
        );

        expect(disabled.param.setValueAtTime).not.toHaveBeenCalled();
        expect(disabled.param.linearRampToValueAtTime).not.toHaveBeenCalled();
        expect(disabled.valueAt(0)).toBe(7.25);

        const absent = makeRecordedParam(7.25);
        scheduleGrinderGain(makeGrinderStrategy(absent.param as unknown as AudioParam), makeLane({ points: [] }));

        expect(absent.param.setValueAtTime).not.toHaveBeenCalled();
        expect(absent.param.linearRampToValueAtTime).not.toHaveBeenCalled();
        expect(absent.valueAt(0)).toBe(7.25);
    });
});
