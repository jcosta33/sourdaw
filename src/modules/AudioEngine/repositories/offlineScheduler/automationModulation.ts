import { AUTOMATION_SLEW_ALPHA, AUTOMATION_SLEW_EPSILON } from '#/utils/automationSlew';

import { applyLimiterCeilingWrite } from '../devices/dynamics/applyLimiterCeilingWrite';
import {
    type OfflineAutomationBinding,
    type OfflineAutomationSegment,
    type OfflineAutomationTarget,
} from '../deviceStrategy/AudioDeviceStrategy';

import { automationCurveWrites } from './automationCurveWrites';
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

type ScheduleModulatedGroupInput = {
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
};

type ModulatedSamples = { times: number[]; values: number[] };
type ModulatedWinner = { stream: AutomationEventStream; value: number };
type ModulatedLaneState = { laneId: string; value: number };

type ModulatedLaneAdvance = {
    laneState: ModulatedLaneState | undefined;
    base: number | undefined;
    terminal: number;
    wrote: boolean;
};

type ModulatedPlanState = {
    previous: number | undefined;
    terminal: number;
    wrote: boolean;
    activeLaneCount: number;
};

type ModulatedPlanSample = {
    smoothed: number;
    seed: number;
    delivered: number;
    activeLaneCount: number;
};

type AudioParamBinding = Extract<OfflineAutomationBinding, { kind: 'audioParam' }>;
type CurveWriteBinding = Extract<OfflineAutomationBinding, { kind: 'curveWrite' }>;
type SegmentsBinding = Extract<OfflineAutomationBinding, { kind: 'segments' }>;

/**
 * Group resolved modulator mappings by the device parameter they drive, in the
 * order the caller supplied them — the order their deltas compose in.
 */
function groupModulatorPlans(plans: readonly OfflineModulatorPlan[] | undefined): Map<string, OfflineModulatorPlan[]> {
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

function isOutsideStreamWindow(
    stream: ModulatedAutomationStream,
    timeFrame: number,
    input: ScheduleModulatedGroupInput
): boolean {
    if (stream.windowEndSeconds === undefined) {
        return false;
    }
    return timeFrame > eventStreamFrame(stream.windowEndSeconds, input.durationSeconds, input.sampleRate);
}

function selectModulatedWinner(
    input: ScheduleModulatedGroupInput,
    timeFrame: number,
    hasMaterialTrackLane: boolean
): { winner: ModulatedWinner | undefined; activeLaneCount: number } {
    let winner: ModulatedWinner | undefined;
    let activeLaneCount = 0;
    for (const stream of input.streams) {
        if (isOutsideStreamWindow(stream, timeFrame, input)) {
            continue;
        }
        const value = automationCurveWrites.sampleCompiledTimeline(
            stream.events,
            timeFrame,
            input.durationSeconds,
            input.sampleRate
        );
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
    return { winner, activeLaneCount };
}

function hasLaneBaseMoved(smoothed: number, seed: number, base: number, input: ScheduleModulatedGroupInput): boolean {
    return Math.abs(smoothed - seed) > AUTOMATION_SLEW_EPSILON && base !== input.quantiseEmit(seed);
}

function advanceModulatedLaneBase(
    laneState: ModulatedLaneState | undefined,
    winner: ModulatedWinner | undefined,
    input: ScheduleModulatedGroupInput,
    terminal: number
): ModulatedLaneAdvance {
    if (winner === undefined) {
        return { laneState: undefined, base: undefined, terminal, wrote: false };
    }
    const entered = laneState === undefined || laneState.laneId !== winner.stream.laneId;
    let seed = winner.value;
    if (!entered) {
        seed = laneState.value;
    }
    let blended = winner.value;
    if (!entered) {
        blended = seed + (winner.value - seed) * AUTOMATION_SLEW_ALPHA;
    }
    const smoothed = input.clampStep(blended);
    const nextLaneState = { laneId: winner.stream.laneId, value: smoothed };
    const base = input.quantiseEmit(smoothed);
    // Transport publishes the slewed base even when its dispatch gate
    // skips. Keep that base separate from the engine's actual terminal.
    if (!entered && !hasLaneBaseMoved(smoothed, seed, base, input)) {
        return { laneState: nextLaneState, base, terminal, wrote: false };
    }
    return { laneState: nextLaneState, base, terminal: base, wrote: true };
}

function clampModulatedTarget(
    plan: OfflineModulatorPlan,
    base: number | undefined,
    beat: number,
    input: ScheduleModulatedGroupInput
): number {
    const source = base ?? plan.baseValue;
    return input.clampStep(Math.min(plan.paramMax, Math.max(plan.paramMin, source + plan.deltaAtBeat(beat))));
}

function hasPlanValueMoved(sample: ModulatedPlanSample, input: ScheduleModulatedGroupInput): boolean {
    return (
        (Math.abs(sample.smoothed - sample.seed) > AUTOMATION_SLEW_EPSILON &&
            sample.delivered !== input.quantiseEmit(sample.seed)) ||
        sample.activeLaneCount > 1
    );
}

function advanceModulatedPlans(
    input: ScheduleModulatedGroupInput,
    beat: number,
    base: number | undefined,
    state: ModulatedPlanState
): ModulatedPlanState {
    const activeLaneCount = state.activeLaneCount;
    let { previous, terminal, wrote } = state;
    for (const plan of input.plans) {
        const target = clampModulatedTarget(plan, base, beat, input);
        const hadPrevious = previous !== undefined;
        const seed = previous ?? target;
        let smoothed = target;
        if (hadPrevious) {
            smoothed = seed + (target - seed) * AUTOMATION_SLEW_ALPHA;
        }
        previous = smoothed;
        const delivered = input.quantiseEmit(smoothed);
        if (!hadPrevious || hasPlanValueMoved({ smoothed, seed, delivered, activeLaneCount }, input)) {
            terminal = delivered;
            wrote = true;
        }
    }
    return { previous, terminal, wrote, activeLaneCount };
}

function planModulatedSamples(input: ScheduleModulatedGroupInput): ModulatedSamples | null {
    const firstPlan = input.plans[0];
    if (firstPlan === undefined) {
        return null;
    }
    const times: number[] = [];
    const values: number[] = [];
    let previous: number | undefined;
    let terminal = firstPlan.baseValue;
    let laneState: ModulatedLaneState | undefined;
    const hasMaterialTrackLane = input.streams.some((stream) => stream.scope === 'track' && !stream.curveCoversNoSpan);
    for (let tick = 0; tick * input.slewTickSeconds < input.durationSeconds; tick++) {
        const timeSeconds = tick * input.slewTickSeconds;
        const timeFrame = eventStreamFrame(timeSeconds, input.durationSeconds, input.sampleRate);
        const beat = input.projectSecondsToBeat(timeSeconds);
        const { winner, activeLaneCount } = selectModulatedWinner(input, timeFrame, hasMaterialTrackLane);
        const lane = advanceModulatedLaneBase(laneState, winner, input, terminal);
        laneState = lane.laneState;
        const planState = advanceModulatedPlans(input, beat, lane.base, {
            previous,
            terminal: lane.terminal,
            wrote: lane.wrote,
            activeLaneCount,
        });
        previous = planState.previous;
        terminal = planState.terminal;
        if (planState.wrote) {
            times.push(timeSeconds);
            values.push(terminal);
        }
    }
    if (times.length === 0) {
        return null;
    }
    return { times, values };
}

function mapAudioParamValue(target: OfflineAutomationTarget, value: number): number {
    if (target.convert) {
        return target.convert(value);
    }
    return value * target.scale + target.offset;
}

function writeModulatedAudioParam(
    binding: AudioParamBinding,
    samples: ModulatedSamples,
    input: ScheduleModulatedGroupInput
): void {
    const firstValue = samples.values[0];
    if (firstValue === undefined) {
        return;
    }
    for (const target of binding.targets) {
        // The seed `scheduleCompiledEventsOnParam` writes when the
        // compensation shift opens a gap at the region start.
        const firstTargetValue = mapAudioParamValue(target, firstValue);
        if (input.compensationDelaySec > 0) {
            target.audioParam.setValueAtTime(firstTargetValue, 0);
        }
        for (const [index, timeSeconds] of samples.times.entries()) {
            const value = samples.values[index];
            if (value === undefined) {
                continue;
            }
            target.audioParam.setValueAtTime(
                mapAudioParamValue(target, value),
                timeSeconds + input.compensationDelaySec
            );
        }
    }
}

function writeModulatedCurve(
    binding: CurveWriteBinding,
    samples: ModulatedSamples,
    input: ScheduleModulatedGroupInput
): void {
    const scheduleFrame = input.scheduleFrame;
    if (!scheduleFrame) {
        return;
    }
    for (const [index, timeSeconds] of samples.times.entries()) {
        const time = timeSeconds + input.compensationDelaySec;
        if (input.sampleRate > 0 && Math.round(time * input.sampleRate) >= input.renderFrames) {
            continue;
        }
        const value = samples.values[index];
        if (value === undefined) {
            continue;
        }
        scheduleFrame(time, () => applyLimiterCeilingWrite(binding.targets, value));
    }
}

function writeModulatedSegments(
    binding: SegmentsBinding,
    samples: ModulatedSamples,
    input: ScheduleModulatedGroupInput
): void {
    // `segments`: one constant segment per block, on the compensated clock the
    // lane families shift by (M-038).
    const segments: OfflineAutomationSegment[] = [];
    for (const [index, timeSeconds] of samples.times.entries()) {
        const value = samples.values[index];
        if (value === undefined) {
            continue;
        }
        const startFrame = eventStreamFrame(
            timeSeconds + input.compensationDelaySec,
            input.durationSeconds,
            input.sampleRate
        );
        const nextTimeSeconds = samples.times[index + 1];
        let endFrame: number;
        if (nextTimeSeconds === undefined) {
            endFrame = eventStreamFrame(input.durationSeconds, input.durationSeconds, input.sampleRate);
        } else {
            endFrame = eventStreamFrame(
                nextTimeSeconds + input.compensationDelaySec,
                input.durationSeconds,
                input.sampleRate
            );
        }
        segments.push({ startFrame, endFrame, startValue: value, endValue: value });
    }
    binding.apply(segments);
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
function scheduleModulatedGroup(input: ScheduleModulatedGroupInput): void {
    const samples = planModulatedSamples(input);
    if (samples === null) {
        return;
    }
    const binding = input.binding;
    if (binding.kind === 'audioParam') {
        writeModulatedAudioParam(binding, samples, input);
        return;
    }
    if (binding.kind === 'curveWrite') {
        writeModulatedCurve(binding, samples, input);
        return;
    }
    writeModulatedSegments(binding, samples, input);
}

export const automationModulation = {
    groupModulatorPlans,
    scheduleModulatedGroup,
};
