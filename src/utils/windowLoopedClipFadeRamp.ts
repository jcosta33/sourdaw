import { type LoopedClipFadeRamp } from './projectLoopedClipFadeEnvelope';

export type LoopedClipFadePoint = Readonly<{
    time: number;
    gain: number;
    kind: 'set' | 'linear';
}>;

function gainAt(ramp: LoopedClipFadeRamp, time: number): number {
    const progress = Math.max(0, Math.min(1, (time - ramp.startTime) / (ramp.endTime - ramp.startTime)));
    return ramp.startGain + progress * (ramp.endGain - ramp.startGain);
}

export function windowLoopedClipFadeRamp(
    ramp: LoopedClipFadeRamp,
    windowStart: number,
    windowEnd: number
): LoopedClipFadePoint[] {
    const points: LoopedClipFadePoint[] = [{ time: windowStart, gain: gainAt(ramp, windowStart), kind: 'set' }];
    if (ramp.startTime > windowStart && ramp.startTime < windowEnd) {
        points.push({ time: ramp.startTime, gain: ramp.startGain, kind: 'set' });
    }
    const rampEnd = Math.min(windowEnd, ramp.endTime);
    if (rampEnd > Math.max(windowStart, ramp.startTime)) {
        points.push({ time: rampEnd, gain: gainAt(ramp, rampEnd), kind: 'linear' });
    }
    return points;
}
