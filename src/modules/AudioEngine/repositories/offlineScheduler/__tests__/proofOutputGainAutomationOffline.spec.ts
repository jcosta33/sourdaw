import { describe, it, expect } from 'vitest';

import { type AutomationLane } from '../../../models/AutomationViewTypes';
import { proofAutomationParamId } from '../../../models/ProofAutomationParams';
import { type OfflineAutomationSegment } from '../../deviceStrategy/AudioDeviceStrategy';
import { NativeDspDeviceStrategy } from '../../deviceStrategy/NativeDspDeviceStrategy';

import { scheduleTrackAutomationFixture } from './scheduleTrackAutomationFixture';

const SAMPLE_RATE = 48_000;
const BEAT_SECONDS_AT_120_BPM = 0.5;

function makeLane(parameterId: string, points: AutomationLane['points'], enabled = true): AutomationLane {
    return {
        id: 'lane-1',
        trackId: 'track-1',
        parameterId,
        parameterName: 'Output Gain',
        points,
        enabled,
        minValue: -24,
        maxValue: 24,
    };
}

function makeProofStrategy(record: (parameterId: string, segments: readonly OfflineAutomationSegment[]) => void) {
    return new NativeDspDeviceStrategy({
        workletNode: {} as AudioWorkletNode,
        ready: Promise.resolve({}),
        acceptsScheduledParam: (name) => proofAutomationParamId(name) !== null,
        scheduleParam: record,
    });
}

function valueAtFrame(segments: readonly OfflineAutomationSegment[], frame: number): number {
    let value = segments[0]?.startValue ?? Number.NaN;
    for (const segment of segments) {
        if (frame < segment.startFrame) {
            return value;
        }
        if (frame >= segment.endFrame) {
            value = segment.endValue;
            continue;
        }
        const span = segment.endFrame - segment.startFrame;
        const fraction = span > 0 ? (frame - segment.startFrame) / span : 1;
        return segment.startValue + (segment.endValue - segment.startValue) * fraction;
    }
    return value;
}

function scheduleThroughProof(
    lane: AutomationLane,
    record: (parameterId: string, segments: readonly OfflineAutomationSegment[]) => void
): void {
    const strategy = makeProofStrategy(record);
    scheduleTrackAutomationFixture({
        lanes: [lane],
        trackId: 'track-1',
        trackGainNode: { gain: {} as AudioParam },
        trackPanNode: { pan: {} as AudioParam },
        deviceEntries: [{ deviceId: 'proof-1', deviceType: 'proof', contributesAudio: true, strategy }],
        durationSeconds: 4,
        changes: [],
        sampleRate: SAMPLE_RATE,
    });
}

describe('Proof output_gain offline automation (#9755)', () => {
    it('resolves the scheduled segment binding only for output_gain', () => {
        const strategy = makeProofStrategy(() => undefined);

        expect(strategy.resolveOfflineAutomation('output_gain')?.kind).toBe('segments');
        expect(strategy.resolveOfflineAutomation('input_gain')).toBeNull();
        expect(strategy.resolveOfflineAutomation('lim_ceiling')).toBeNull();
    });

    it('schedules the lane’s frames and dB values through the segment binding', () => {
        let scheduledParameterId = '';
        let scheduled: readonly OfflineAutomationSegment[] = [];
        const lane = makeLane('proof-1:output_gain', [
            { id: 'start', beat: 0, value: 0, curve: 'step', tension: 0 },
            { id: 'drop', beat: 2, value: -24, curve: 'step', tension: 0 },
        ]);

        scheduleThroughProof(lane, (parameterId, segments) => {
            scheduledParameterId = parameterId;
            scheduled = segments;
        });

        expect(scheduledParameterId).toBe('output_gain');
        expect(scheduled.length).toBeGreaterThan(0);
        // Beat 2 at 120 BPM is 48,000 frames. The first half holds the lane's
        // opening value, and the second half reaches the -24 dB step through the
        // shared slew so the print follows the lane rather than the static knob.
        expect(valueAtFrame(scheduled, 0)).toBeCloseTo(0, 6);
        expect(valueAtFrame(scheduled, 24_000)).toBeCloseTo(0, 6);
        const stepFrame = 2 * BEAT_SECONDS_AT_120_BPM * SAMPLE_RATE;
        expect(stepFrame).toBe(48_000);
        expect(valueAtFrame(scheduled, stepFrame - 480)).toBeCloseTo(0, 6);
        // α = 0.4 per 10 ms tick: ten ticks after the step the slew is past
        // -23.8 dB, so the print's audible fall is not left at the static value.
        expect(valueAtFrame(scheduled, stepFrame + 4_800)).toBeLessThan(-23);
        expect(valueAtFrame(scheduled, 4 * SAMPLE_RATE - 1)).toBeCloseTo(-24, 1);
    });

    it('schedules nothing for a disabled lane or a Proof parameter outside the binding', () => {
        const writes: string[] = [];
        const record = (parameterId: string): void => {
            writes.push(parameterId);
        };

        scheduleThroughProof(
            makeLane(
                'proof-1:output_gain',
                [
                    { id: 'start', beat: 0, value: 0, curve: 'linear', tension: 0 },
                    { id: 'end', beat: 2, value: -24, curve: 'linear', tension: 0 },
                ],
                false
            ),
            record
        );
        scheduleThroughProof(
            makeLane('proof-1:input_gain', [
                { id: 'start', beat: 0, value: 0, curve: 'linear', tension: 0 },
                { id: 'end', beat: 2, value: 6, curve: 'linear', tension: 0 },
            ]),
            record
        );
        expect(writes).toEqual([]);
    });
});
