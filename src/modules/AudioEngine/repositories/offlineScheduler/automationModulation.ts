import { AUTOMATION_SLEW_ALPHA, AUTOMATION_SLEW_EPSILON } from '#/utils/automationSlew';

import { applyLimiterCeilingWrite } from '../devices/dynamics/applyLimiterCeilingWrite';
import { type OfflineAutomationBinding, type OfflineAutomationSegment } from '../deviceStrategy/AudioDeviceStrategy';

import { sampleCompiledTimeline } from './automationCurveWrites';
import { eventStreamFrame } from './eventStreamFrame';
import { type ScheduleCall } from './makeOfflineFrameScheduler';
import { type AutomationEventStream } from './mergeAutomationEventStreams';

/**
 * One resolved modulator mapping aimed at a device parameter of this track —
 * the offline scheduler's plain-data half of live `applyModulationToEngine`.
 * Built per render by `buildOfflineModulatorPlans` (Automation's modulation
 * use cases, which own the curve and the binding law) and handed in here, a
 * repository, as data: this module cannot read the modulator store or its
 * dependency seam, exactly as it cannot read Arrangement's parameter law.
 *
 * The scheduler composes the delta onto the parameter's base in live's order —
 * base (the automation the lane families applied, else the persisted base) +
 * `deltaAtBeat`, clamped to the declared range, slewed at the live modulation
 * alpha, quantised on delivery — one sample per slew tick across the render,
 * which is the offline grain of live's per-tick write.
 */
export type OfflineModulatorPlan = {
    /** The track the mapped device lives on — the caller filters plans per scheduling pass with it. */
    targetTrackId: string;
    deviceId: string;
    parameterId: string;
    deviceType: string;
    /** The persisted device value — the base when no lane automates the parameter. */
    baseValue: number;
    paramMin: number;
    paramMax: number;
    /** `computeModulatorValue(modulator, beat) × amount × (max − min)`, in device units. */
    deltaAtBeat: (beat: number) => number;
};

export type ModulatedAutomationStream = AutomationEventStream & { curveCoversNoSpan: boolean };

/**
 * Group resolved modulator mappings by the device parameter they drive, in the
 * order the caller supplied them — the order their deltas compose in.
 */
export function groupModulatorPlans(
    plans: readonly OfflineModulatorPlan[] | undefined
): Map<string, OfflineModulatorPlan[]> {
    const plansByGroup = new Map<string, OfflineModulatorPlan[]>();
    for (const plan of plans ?? []) {
        const key = `${plan.deviceId}::${plan.parameterId}`;
        const plans = plansByGroup.get(key);
        if (plans) {
            plans.push(plan);
        } else {
            plansByGroup.set(key, [plan]);
        }
    }
    return plansByGroup;
}

/**
 * The composed base+delta schedule for one modulator group, replacing the
 * parameter's plain lane schedule — the offline grain of live's per-tick
 * modulation write.
 *
 * Live order (`applyModulationToEngine`): base (the automation applied this
 * tick, else the persisted base) + delta, clamped to the declared range,
 * slewed per ordered mapping, quantised on delivery. The block grid is the slew
 * tick, the same grain live's scheduler writes at, walked through the tempo
 * map so the beat-based curves sample at the beat each block moment actually
 * is. Every ordered mapping advances one shared continuous slot. The terminal
 * retains the last actual write when a later mapping skips delivery.
 */
export function scheduleModulatedGroup(input: {
    plans: readonly OfflineModulatorPlan[];
    binding: OfflineAutomationBinding;
    /** Canonical device-unit lane streams, before any binding conversion or slew. */
    streams: readonly ModulatedAutomationStream[];
    scheduleFrame?: ScheduleCall;
    renderFrames: number;
    durationSeconds: number;
    slewTickSeconds: number;
    projectSecondsToBeat: (seconds: number) => number;
    sampleRate: number;
    compensationDelaySec: number;
    clampStep: (value: number) => number;
    quantiseEmit: (value: number) => number;
}): void {
    const { plans, binding, streams, scheduleFrame, renderFrames } = input;
    const times: number[] = [];
    const values: number[] = [];
    let previous: number | undefined;
    let terminal = plans[0]!.baseValue;
    let laneState: { laneId: string; value: number } | undefined;
    const hasMaterialTrackLane = streams.some((stream) => stream.scope === 'track' && !stream.curveCoversNoSpan);
    for (let tick = 0; tick * input.slewTickSeconds < input.durationSeconds; tick++) {
        const timeSeconds = tick * input.slewTickSeconds;
        const timeFrame = eventStreamFrame(timeSeconds, input.durationSeconds, input.sampleRate);
        const beat = input.projectSecondsToBeat(timeSeconds);
        let winner: { stream: AutomationEventStream; value: number } | undefined;
        let activeLaneCount = 0;
        for (const stream of streams) {
            if (
                stream.windowEndSeconds !== undefined &&
                timeFrame > eventStreamFrame(stream.windowEndSeconds, input.durationSeconds, input.sampleRate)
            ) {
                continue;
            }
            const value = sampleCompiledTimeline(stream.events, timeFrame, input.durationSeconds, input.sampleRate);
            if (value === null) {
                continue;
            }
            activeLaneCount++;
            // Live counts every active lane for modulation's delivery gate,
            // but its automation pass suppresses a held track duplicate when
            // a material sibling owns the curve (#4928).
            if (stream.scope === 'track' && stream.curveCoversNoSpan && hasMaterialTrackLane) {
                continue;
            }
            if (!winner || stream.scope === 'clip' || winner.stream.scope !== 'clip') {
                winner = { stream, value };
            }
        }
        let base: number | undefined;
        let wrote = false;
        if (winner) {
            const entered = laneState?.laneId !== winner.stream.laneId;
            const seed = entered ? winner.value : laneState!.value;
            const smoothed = input.clampStep(
                entered ? winner.value : seed + (winner.value - seed) * AUTOMATION_SLEW_ALPHA
            );
            laneState = { laneId: winner.stream.laneId, value: smoothed };
            base = input.quantiseEmit(smoothed);
            // Transport publishes the slewed base even when its dispatch gate
            // skips. Keep that base separate from the engine's actual terminal.
            if (entered || (Math.abs(smoothed - seed) > AUTOMATION_SLEW_EPSILON && base !== input.quantiseEmit(seed))) {
                terminal = base;
                wrote = true;
            }
        } else {
            laneState = undefined;
        }
        for (const plan of plans) {
            const target = input.clampStep(
                Math.min(plan.paramMax, Math.max(plan.paramMin, (base ?? plan.baseValue) + plan.deltaAtBeat(beat)))
            );
            const hadPrevious = previous !== undefined;
            const seed = previous ?? target;
            const smoothed = hadPrevious ? seed + (target - seed) * AUTOMATION_SLEW_ALPHA : target;
            previous = smoothed;
            const delivered = input.quantiseEmit(smoothed);
            if (
                !hadPrevious ||
                (Math.abs(smoothed - seed) > AUTOMATION_SLEW_EPSILON && delivered !== input.quantiseEmit(seed)) ||
                activeLaneCount > 1
            ) {
                terminal = delivered;
                wrote = true;
            }
        }
        if (wrote) {
            times.push(timeSeconds);
            values.push(terminal);
        }
    }
    if (times.length === 0) {
        return;
    }

    const writeTime = (timeSeconds: number): number => timeSeconds + input.compensationDelaySec;

    if (binding.kind === 'audioParam') {
        for (const target of binding.targets) {
            // The seed `scheduleCompiledEventsOnParam` writes when the
            // compensation shift opens a gap at the region start.
            const firstValue = target.convert ? target.convert(values[0]!) : values[0]! * target.scale + target.offset;
            if (input.compensationDelaySec > 0) {
                target.audioParam.setValueAtTime(firstValue, 0);
            }
            for (let index = 0; index < times.length; index++) {
                const value = values[index]!;
                target.audioParam.setValueAtTime(
                    target.convert ? target.convert(value) : value * target.scale + target.offset,
                    writeTime(times[index]!)
                );
            }
        }
        return;
    }
    if (binding.kind === 'curveWrite') {
        if (!scheduleFrame) {
            return;
        }
        for (let index = 0; index < times.length; index++) {
            const time = writeTime(times[index]!);
            if (input.sampleRate > 0 && Math.round(time * input.sampleRate) >= renderFrames) {
                continue;
            }
            const value = values[index]!;
            scheduleFrame(time, () => applyLimiterCeilingWrite(binding.targets, value));
        }
        return;
    }
    // `segments`: one constant segment per block, on the compensated clock the
    // lane families shift by (M-038).
    const segments: OfflineAutomationSegment[] = [];
    for (let index = 0; index < times.length; index++) {
        const startFrame = eventStreamFrame(writeTime(times[index]!), input.durationSeconds, input.sampleRate);
        const isLast = index === times.length - 1;
        const endFrame = isLast
            ? eventStreamFrame(input.durationSeconds, input.durationSeconds, input.sampleRate)
            : eventStreamFrame(writeTime(times[index + 1]!), input.durationSeconds, input.sampleRate);
        segments.push({ startFrame, endFrame, startValue: values[index]!, endValue: values[index]! });
    }
    binding.apply(segments);
}
