import { boundAutomationLaneValue } from '#/utils/automationLaneBound';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { type OfflineCurveWriteTargets } from '../../models/OfflineCurveWriteTargets';
import { applyLimiterCeilingWrite } from '../devices/dynamics/applyLimiterCeilingWrite';

import { type CompiledAutomationEvent, type CompiledValueBound } from './compileAutomationEvents';
import { eventStreamFrame } from './eventStreamFrame';
import { type ScheduleCall } from './makeOfflineFrameScheduler';

/**
 * The offline half of the live path's `clampToLaneRange` — the shared
 * `boundAutomationLaneValue` kernel (`#/utils/automationLaneBound`), evaluated
 * on the same inputs. The law and its reasons live on the kernel; this wrapper
 * resolves the lane's floor, declared ceiling and derived ceiling once per lane
 * — all three are pure functions of the lane, so resolving them here rather
 * than once per value changes nothing about the result. The bracket stays a
 * parameter, because it is the one input that varies per value, and
 * `compileAutomationEvents` supplies the same pair live's binary search does.
 *
 * Returns `undefined` when the lane declares no usable range, matching live's
 * non-finite guard — several specs build lanes with only the fields their
 * assertions touch, and a `NaN` bound would silence the render.
 */
function resolveLaneValueBound(
    sourceLane: Pick<AutomationLane, 'minValue' | 'maxValue'>,
    derivedCeiling: number
): CompiledValueBound | undefined {
    const floor = sourceLane.minValue;
    const declared = sourceLane.maxValue;
    if (!Number.isFinite(floor) || !Number.isFinite(declared)) {
        return undefined;
    }
    return (value, segmentFirstValue, segmentSecondValue) =>
        boundAutomationLaneValue({
            value,
            declaredMin: floor,
            declaredMax: declared,
            derivedCeiling,
            segmentFirstValue,
            segmentSecondValue,
        });
}

/**
 * Write a frame-addressed lane's compiled points through the render's frame
 * scheduler.
 *
 * A value with no `AudioParam` cannot be ramped: each compiled point rebuilds
 * the device-side curve and Web Audio holds it until the next point, so the
 * writes are discrete and land on the frames the compiled points fall on. The
 * caller compiles those points with the same device slew the other
 * device-parameter branches use, so they are the glided grid the monitor
 * follows rather than one write per source point. The `compensationDelaySec`
 * shift is `scheduleAutomationOnParam`'s, for its reason (M-038): clip audio is
 * shifted by the track's latency compensation, so the automation that shapes it
 * must shift identically, and the region-start seed is re-anchored at 0 so the
 * gap the shift opens holds the lane's opening value.
 */
type ScheduleCurveWritePointsInput = {
    targets: OfflineCurveWriteTargets;
    events: readonly CompiledAutomationEvent[];
    clampValue: (value: number) => number;
    compensationDelaySec: number;
    scheduleFrame: ScheduleCall;
};

function scheduleCurveWritePoints(input: ScheduleCurveWritePointsInput): void {
    const { targets, events, clampValue, compensationDelaySec, scheduleFrame } = input;
    const seed = events[0];
    if (compensationDelaySec > 0 && seed && seed.type === 'set' && seed.timeSeconds === 0) {
        const seedValue = clampValue(seed.value);
        scheduleFrame(0, () => applyLimiterCeilingWrite(targets, seedValue));
    }
    for (const event of events) {
        const value = clampValue(event.value);
        scheduleFrame(event.timeSeconds + compensationDelaySec, () => applyLimiterCeilingWrite(targets, value));
    }
}

/**
 * The raw device-unit value of one lane's compiled curve at a region-relative
 * sample frame, or `null` before its scope opens. Binding conversion and both live
 * slew/write gates run only after scope resolution below.
 *
 * A `linear` event ramps from the previous event's value to its own over the
 * span between them (`scheduleCompiledEventsOnParam` writes exactly that
 * timeline); a `set` anchors and holds. Comparing on the render frame grid
 * admits a tick on the same frame as an event even when rebasing their project
 * seconds across a tempo step gives slightly different floating-point values.
 */
function sampleCompiledTimeline(
    events: readonly CompiledAutomationEvent[],
    timeFrame: number,
    durationSeconds: number,
    sampleRate: number
): number | null {
    const first = events[0];
    if (!first) {
        return null;
    }
    let previousFrame = eventStreamFrame(first.timeSeconds, durationSeconds, sampleRate);
    if (timeFrame < previousFrame) {
        return null;
    }
    let previous = first;
    let next: CompiledAutomationEvent | undefined;
    let nextFrame = previousFrame;
    for (let index = 1; index < events.length; index++) {
        const event = events[index];
        if (event === undefined) {
            continue;
        }
        const eventFrame = eventStreamFrame(event.timeSeconds, durationSeconds, sampleRate);
        if (eventFrame > timeFrame) {
            next = event;
            nextFrame = eventFrame;
            break;
        }
        previous = event;
        previousFrame = eventFrame;
    }
    if (next && next.type === 'linear' && nextFrame > previousFrame) {
        const fraction = (timeFrame - previousFrame) / (nextFrame - previousFrame);
        return previous.value + (next.value - previous.value) * fraction;
    }
    return previous.value;
}

function resolveClipWindowEndFrame(input: {
    clipWindowEndSeconds: number | undefined;
    compensationDelaySec: number;
    durationSeconds: number;
    segmentFrameHorizonSeconds: number | undefined;
    sampleRate: number;
}): number | undefined {
    const { clipWindowEndSeconds, compensationDelaySec, durationSeconds, segmentFrameHorizonSeconds, sampleRate } =
        input;
    if (clipWindowEndSeconds === undefined) {
        return undefined;
    }
    return eventStreamFrame(
        (clipWindowEndSeconds > 0 ? compensationDelaySec : 0) + clipWindowEndSeconds,
        segmentFrameHorizonSeconds ?? durationSeconds,
        sampleRate
    );
}

export const automationCurveWrites = {
    resolveLaneValueBound,
    scheduleCurveWritePoints,
    sampleCompiledTimeline,
    resolveClipWindowEndFrame,
};
