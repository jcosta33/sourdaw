import { getDeviceAutomationParameterId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';

import { createExportError } from '../../errors/ExportError';
import { clampRenderFrameCount } from '../clampRenderFrameCount';
import { type OfflineAutomationBinding, type OfflineAutomationTarget } from '../deviceStrategy/AudioDeviceStrategy';

import { automationCurveWrites } from './automationCurveWrites';
import { automationEventGroups, type AutomationEventGroup, type AutomationSegmentGroup } from './automationEventGroups';
import { type AutomationLaneSource } from './automationLaneSource';
import { type ModulatedAutomationStream, type OfflineModulatorPlan } from './automationModulation';
import {
    type AutomationTempoChange,
    type OfflineDeviceAutomationLaw,
    type ScheduleTrackAutomationDeviceEntry,
} from './automationSchedulingContract';
import { compileAutomationEvents } from './compileAutomationEvents';
import { compileAutomationSegments } from './compileAutomationSegments';
import { type ScheduleCall } from './makeOfflineFrameScheduler';
import { unrenderableAutomationRefusal } from './refuseUnrenderableAutomation';
import { scheduleCompiledEventsOnParam } from './scheduleCompiledEventsOnParam';

type DeviceSlewGrid = {
    alpha: number;
    tickSeconds: number;
};

type ScheduleDeviceAutomationInput = {
    source: AutomationLaneSource;
    deviceEntries: ScheduleTrackAutomationDeviceEntry[];
    deviceParameterLaw: OfflineDeviceAutomationLaw;
    scheduleFrame: ScheduleCall | undefined;
    changes: AutomationTempoChange[];
    regionStartSeconds: number;
    projectBeatToSeconds: (beat: number) => number;
    durationSeconds: number;
    sampleRate: number;
    compensationDelaySec: number;
    segmentFrameHorizonSeconds: number | undefined;
    slewTickSeconds: number;
    deviceSlewGrid: DeviceSlewGrid;
    segmentGroupsByKey: Map<string, AutomationSegmentGroup>;
    eventGroupsByKey: Map<string, AutomationEventGroup>;
    modulatorPlansByGroup: Map<string, OfflineModulatorPlan[]>;
    deviceUnitStreamsByKey: Map<string, ModulatedAutomationStream[]>;
};

type DeviceSchedulingContext = {
    scheduling: ScheduleDeviceAutomationInput;
    candidate: ScheduleTrackAutomationDeviceEntry;
    parameterId: string;
    groupKey: string;
    clampStep: (value: number) => number;
    quantiseEmit: (value: number) => number;
};

type SegmentsBinding = Extract<OfflineAutomationBinding, { kind: 'segments' }>;
type CurveWriteBinding = Extract<OfflineAutomationBinding, { kind: 'curveWrite' }>;
type AudioParamBinding = Extract<OfflineAutomationBinding, { kind: 'audioParam' }>;

type AudioParamTargetInput = DeviceSchedulingContext & {
    target: OfflineAutomationTarget;
    targetIndex: number;
};

export function scheduleDeviceAutomation(input: ScheduleDeviceAutomationInput): void {
    const { source } = input;
    const { lane } = source;
    // Resolve the target on the *live* predicate, then ask whether that
    // device can be automated offline. Two steps, not one conjunction: a
    // conjunction can hand a legacy bare lane to a different device than the
    // monitor picked, because ambiguity is resolved over whichever devices
    // the predicate admitted.
    const deviceIndex = resolveDeviceAutomationTargetIndex(lane.parameterId, input.deviceEntries, (candidate, id) =>
        input.deviceParameterLaw.acceptsAutomation({
            deviceId: candidate.deviceId,
            deviceType: candidate.deviceType,
            parameterId: id,
        })
    );
    const parameterId = getDeviceAutomationParameterId(lane.parameterId);
    if (deviceIndex < 0 || !parameterId) {
        return;
    }
    const candidate = input.deviceEntries[deviceIndex];
    if (!candidate) {
        return;
    }
    const binding = candidate.strategy.resolveOfflineAutomation(parameterId);
    if (!binding) {
        // A parameter this strategy cannot bind offline is dropped
        // without failing an unrelated print. Some are true structural
        // exemptions (a reverb impulse re-render); others are known
        // silent gaps the offline automation census carries as reasoned
        // rows (#3739). The limiter ceiling used to be one of these; it
        // resolves a `curveWrite` binding now (#4437), and a
        // frame-addressed lane that cannot be written does refuse — see
        // the branch below.
        return;
    }
    const { clampStep, quantiseEmit } = resolveDeviceCallbacks(input.deviceParameterLaw, candidate, parameterId);
    const groupKey = `${candidate.deviceId}::${parameterId}`;
    const context: DeviceSchedulingContext = {
        scheduling: input,
        candidate,
        parameterId,
        groupKey,
        clampStep,
        quantiseEmit,
    };
    if (input.modulatorPlansByGroup.has(groupKey)) {
        scheduleModulatorPlanFeed({ ...context, binding });
        return;
    }
    if (binding.kind === 'segments') {
        scheduleSegmentsBinding({ ...context, binding });
        return;
    }
    if (binding.kind === 'curveWrite') {
        scheduleCurveWriteBinding({ ...context, binding });
        return;
    }
    scheduleAudioParamTargets({ ...context, binding });
}

function resolveDeviceCallbacks(
    deviceParameterLaw: OfflineDeviceAutomationLaw,
    candidate: ScheduleTrackAutomationDeviceEntry,
    parameterId: string
): { clampStep: (value: number) => number; quantiseEmit: (value: number) => number } {
    function clampStep(value: number): number {
        return deviceParameterLaw.clampValue({
            deviceId: candidate.deviceId,
            deviceType: candidate.deviceType,
            paramId: parameterId,
            value,
        });
    }
    // Deliberately NOT composed into `clampStep`: that function is the
    // recurrence's feedback, and rounding there dead-zones the glide.
    // This one runs on the emitted sample only — the offline analogue of
    // live's `quantiseDeviceParameterValue(smoothed)` just before
    // `updateDeviceParam`.
    function quantiseEmit(value: number): number {
        return deviceParameterLaw.quantiseValue({
            deviceId: candidate.deviceId,
            deviceType: candidate.deviceType,
            paramId: parameterId,
            value,
        });
    }
    return { clampStep, quantiseEmit };
}

function scheduleModulatorPlanFeed(input: DeviceSchedulingContext & { binding: OfflineAutomationBinding }): void {
    const { scheduling, candidate, parameterId, groupKey, binding } = input;
    if (binding.kind === 'curveWrite' && !scheduling.scheduleFrame) {
        const refusal = unrenderableAutomationRefusal({
            deviceType: candidate.deviceType,
            parameterId,
            contributesAudio: candidate.contributesAudio,
        });
        if (refusal !== null) {
            throw createExportError(refusal);
        }
        return;
    }
    // Compile the source curve once in device units. Alpha one
    // preserves the compiler's tick-resolution curve sampling but
    // leaves the actual live recurrence and delivery gate to the
    // modulated-group application.
    const events = compileAutomationEvents(
        scheduling.source.points,
        scheduling.durationSeconds,
        scheduling.changes,
        scheduling.regionStartSeconds,
        scheduling.projectBeatToSeconds,
        {
            ...scheduling.source.boundOptions,
            slew: { alpha: 1, tickSeconds: scheduling.slewTickSeconds },
            activeWindowSeconds: scheduling.source.activeWindowSeconds,
            valueScale: scheduling.source.laneScale,
        }
    );
    const streams = scheduling.deviceUnitStreamsByKey.get(groupKey) ?? [];
    const firstBeat = scheduling.source.points[0]?.beat;
    streams.push({
        laneId: scheduling.source.lane.id,
        scope: scheduling.source.scope,
        events,
        windowEndSeconds: scheduling.source.clipWindowEndSeconds,
        curveCoversNoSpan: scheduling.source.points.every((point) => point.beat === firstBeat),
    });
    scheduling.deviceUnitStreamsByKey.set(groupKey, streams);
}

function scheduleSegmentsBinding(input: DeviceSchedulingContext & { binding: SegmentsBinding }): void {
    const { scheduling, candidate, parameterId, groupKey, binding, clampStep, quantiseEmit } = input;
    // `compensationDelaySec` shifts every emitted segment's frame
    // exactly as `scheduleAutomationOnParam` shifts its AudioParam
    // writes and `scheduleCurveWritePoints` shifts its frame writes
    // in the curve-write branch (M-038): clip audio is delayed by the track's latency
    // compensation before it reaches the devices, so a device's
    // segment-bound automation must land on that same delayed
    // clock or the worklet steps it before the audio it shapes.
    const segments = compileAutomationSegments(
        scheduling.source.points,
        scheduling.durationSeconds,
        scheduling.changes,
        scheduling.sampleRate,
        scheduling.regionStartSeconds,
        scheduling.projectBeatToSeconds,
        scheduling.compensationDelaySec,
        {
            // The lane's declared range runs before the device law,
            // exactly where live runs it: `getAutomationValueAtBeat`
            // bounds the curve, then `applyAutomation` slews and
            // applies `clampDeviceParameterValue` (#2538). The
            // device law below is the *parameter's* range — a
            // different, usually wider question than what this
            // lane's own points declare.
            ...scheduling.source.boundOptions,
            slew: { ...scheduling.deviceSlewGrid, clampStep, quantiseEmit },
            activeWindowSeconds: scheduling.source.activeWindowSeconds,
            valueScale: scheduling.source.laneScale,
        },
        scheduling.segmentFrameHorizonSeconds
    );
    // Collected, not applied — see `segmentGroupsByKey` and the
    // merge pass in the scheduling entry. `apply` is the same call on every
    // lane that resolves this (device, parameter) pair, so the last
    // one resolved is as good as any to hold it. The scope and the
    // window end are the resolution law's inputs (#4736): a
    // clip-scoped lane owns every span its clip window covers.
    automationEventGroups.collectDeviceSegmentStream(scheduling.segmentGroupsByKey, {
        groupKey,
        apply: binding.apply,
        deviceId: candidate.deviceId,
        parameterId,
        laneId: scheduling.source.lane.id,
        scope: scheduling.source.scope,
        segments,
        windowEndFrame: scheduling.source.clipWindowEndFrame,
    });
}

function scheduleCurveWriteBinding(input: DeviceSchedulingContext & { binding: CurveWriteBinding }): void {
    const { scheduling, candidate, parameterId, groupKey, binding, clampStep, quantiseEmit } = input;
    const scheduleFrame = scheduling.scheduleFrame;
    if (!scheduleFrame) {
        // Fail closed: this lane's writes have nowhere to land, and a
        // bare `continue` would report the render successful with the
        // lane's moves missing from it. Only a strip that prints
        // refuses — a strip that cannot reach the print contributes
        // silence by construction, so failing over its lane would
        // fail an export over audio that was never going to be in it
        // (#4376); the refusal answers `null` for it.
        const refusal = unrenderableAutomationRefusal({
            deviceType: candidate.deviceType,
            parameterId,
            contributesAudio: candidate.contributesAudio,
        });
        if (refusal === null) {
            return;
        }
        throw createExportError(refusal);
    }
    const frameSchedule = scheduleFrame;
    // The lane's declared range runs before the device law, exactly
    // as it does for the other two kinds (#2538); `scheduleCurveWritePoints`
    // applies the device clamp to every emitted point. The slew is
    // the other branches' too: live runs `slewStep` then the
    // declared-range clamp on every device parameter including this
    // one (`applyAutomation`), so without it the export stepped the
    // ceiling at each point while the monitor glided between them.
    const events = compileAutomationEvents(
        scheduling.source.points,
        scheduling.durationSeconds,
        scheduling.changes,
        scheduling.regionStartSeconds,
        scheduling.projectBeatToSeconds,
        {
            ...scheduling.source.boundOptions,
            slew: { ...scheduling.deviceSlewGrid, clampStep, quantiseEmit },
            activeWindowSeconds: scheduling.source.activeWindowSeconds,
            valueScale: scheduling.source.laneScale,
        }
    );
    // A write the render cannot reach is dropped, for a reason the
    // AudioParam kinds do not have: `OfflineAudioContext.suspend`
    // rejects a time at or past the render's last frame, and the
    // frame scheduler's rejection fallback fires the callback at
    // once — an end-of-render ceiling applied from frame 0 for the
    // whole buffer. Such a write could not reach the buffer anyway,
    // while a write inside the render is scheduled as it always was.
    //
    // The bound is the context's frame count, resolved by the same
    // `clampRenderFrameCount` the render root builds the context
    // with. Re-deriving it here as `floor(durationSeconds *
    // sampleRate)` was a frame short of the `ceil` the buffer holds
    // — durations are beat-derived, so the product is rarely whole —
    // and it dropped the write quantising to the render's last valid
    // frame, leaving the tail on the previous ceiling. It also
    // ignored the `MAX_OFFLINE_FRAMES` clamp a truncated render's
    // context actually got.
    const renderFrames = clampRenderFrameCount({
        durationSeconds: scheduling.durationSeconds,
        sampleRate: scheduling.sampleRate,
    });
    function scheduleWithinRender(time: number | undefined, call: () => void): void {
        if (
            scheduling.sampleRate > 0 &&
            time !== undefined &&
            Math.round(time * scheduling.sampleRate) >= renderFrames
        ) {
            return;
        }
        frameSchedule(time, call);
    }
    // Collected, not applied — see `eventGroupsByKey` and the merge
    // pass in the scheduling entry. The write schedule the group resolves
    // applies once per parameter, by the scope law, instead of two
    // lanes racing one target in lane-array order.
    automationEventGroups.collectDeviceEventStream(scheduling.eventGroupsByKey, {
        groupKey,
        deviceId: candidate.deviceId,
        parameterId,
        laneId: scheduling.source.lane.id,
        scope: scheduling.source.scope,
        targetIndex: 0,
        events,
        windowEndSeconds: scheduling.source.clipWindowEndSeconds,
        apply: (mergedEvents) =>
            automationCurveWrites.scheduleCurveWritePoints({
                targets: binding.targets,
                events: mergedEvents,
                clampValue: clampStep,
                compensationDelaySec: scheduling.compensationDelaySec,
                scheduleFrame: scheduleWithinRender,
            }),
    });
}

function scheduleAudioParamTargets(input: DeviceSchedulingContext & { binding: AudioParamBinding }): void {
    for (const [targetIndex, target] of input.binding.targets.entries()) {
        // Every target of the parameter compiles the same timeline —
        // the options below differ only in how values map into the
        // param's units — so the group's scope resolution in the scheduling
        // entry's apply phase, which is decided on frames and lane order and
        // never on values, is consistent across the targets of one parameter.
        scheduleAudioParamTarget({ ...input, target, targetIndex });
    }
}

function scheduleAudioParamTarget(input: AudioParamTargetInput): void {
    if (input.target.convert) {
        scheduleConvertedAudioParamTarget(input);
        return;
    }
    scheduleAffineAudioParamTarget(input);
}

function scheduleConvertedAudioParamTarget(input: AudioParamTargetInput): void {
    const { scheduling, candidate, parameterId, groupKey, target, targetIndex, clampStep, quantiseEmit } = input;
    const convert = target.convert;
    if (!convert) {
        return;
    }
    // Non-affine device→AudioParam law (dB→linear, a delay
    // floor). Live slews, clamps and quantises in DEVICE units
    // and converts once at `updateDeviceParam`, so the slew
    // here must run in device units too: no affine scale or
    // offset, the unmapped device law, and the conversion
    // applied at write time by `emitTransform`. Only the link
    // scale composes with the device scalar, exactly as it
    // composes before live's parameter-family transform.
    const events = compileAutomationEvents(
        scheduling.source.points,
        scheduling.durationSeconds,
        scheduling.changes,
        scheduling.regionStartSeconds,
        scheduling.projectBeatToSeconds,
        {
            ...scheduling.source.boundOptions,
            slew: { ...scheduling.deviceSlewGrid, clampStep, quantiseEmit },
            activeWindowSeconds: scheduling.source.activeWindowSeconds,
            valueScale: scheduling.source.laneScale,
            emitTransform: convert,
        }
    );
    // Collected, not applied — see `eventGroupsByKey` and the
    // merge pass in the scheduling entry.
    automationEventGroups.collectDeviceEventStream(scheduling.eventGroupsByKey, {
        groupKey,
        deviceId: candidate.deviceId,
        parameterId,
        laneId: scheduling.source.lane.id,
        scope: scheduling.source.scope,
        targetIndex,
        events,
        windowEndSeconds: scheduling.source.clipWindowEndSeconds,
        apply: (mergedEvents) =>
            scheduleCompiledEventsOnParam(target.audioParam, mergedEvents, scheduling.compensationDelaySec),
    });
}

function scheduleAffineAudioParamTarget(input: AudioParamTargetInput): void {
    const { scheduling, candidate, parameterId, groupKey, target, targetIndex, clampStep, quantiseEmit } = input;
    const { scale, offset } = target;
    // Compose linkScale with the device binding's unit scale/offset as
    // one affine post-transform: paramValue = interpolate(source) *
    // (linkScale * scale) + offset — evaluated on the unscaled source
    // curve (AU-3), never a pre-scale of point.value.
    //
    // The declared-range clamp is a law on the *device parameter*, but
    // the value inside the slew here is already in AudioParam units.
    // Map back through the binding's affine, clamp, map forward. The
    // affine is monotone and invertible, and `slewStep` is affine-
    // equivariant, so this is exactly the live device-space
    // recurrence viewed in AudioParam units — not an approximation.
    let clampScaledStep: ((scaled: number) => number) | undefined;
    if (scale !== 0) {
        clampScaledStep = (scaled: number): number => clampStep((scaled - offset) / scale) * scale + offset;
    }
    // The type law is a law on the *device* value too, so it maps
    // back through the same affine before rounding and forward after.
    // Rounding in AudioParam units would snap to a grid of 1 there —
    // for a binding with `scale: 10` that is a tenth of a bit depth.
    let quantiseScaledEmit: ((scaled: number) => number) | undefined;
    if (scale !== 0) {
        quantiseScaledEmit = (scaled: number): number => quantiseEmit((scaled - offset) / scale) * scale + offset;
    }
    const paramOptions = {
        // Same order as the segments binding above: the lane's
        // declared range on the unscaled source curve, before
        // the binding's affine and before the slew's device-law
        // clamp (#2538).
        ...scheduling.source.boundOptions,
        slew: { ...scheduling.deviceSlewGrid, clampStep: clampScaledStep, quantiseEmit: quantiseScaledEmit },
        activeWindowSeconds: scheduling.source.activeWindowSeconds,
        valueScale: scheduling.source.laneScale * scale,
        valueOffset: offset,
    };
    const events = compileAutomationEvents(
        scheduling.source.points,
        scheduling.durationSeconds,
        scheduling.changes,
        scheduling.regionStartSeconds,
        scheduling.projectBeatToSeconds,
        paramOptions
    );
    // Collected, not applied — see `eventGroupsByKey` and the merge
    // pass in the scheduling entry.
    automationEventGroups.collectDeviceEventStream(scheduling.eventGroupsByKey, {
        groupKey,
        deviceId: candidate.deviceId,
        parameterId,
        laneId: scheduling.source.lane.id,
        scope: scheduling.source.scope,
        targetIndex,
        events,
        windowEndSeconds: scheduling.source.clipWindowEndSeconds,
        apply: (mergedEvents) =>
            scheduleCompiledEventsOnParam(target.audioParam, mergedEvents, scheduling.compensationDelaySec),
    });
}
