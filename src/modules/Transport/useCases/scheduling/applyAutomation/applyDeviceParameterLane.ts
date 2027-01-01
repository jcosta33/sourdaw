import { type Device, resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { quantiseDeviceParameterValue } from '#/modules/Arrangement/useCases';
import {
    holdWebFallbackDeviceParam,
    isDeviceCarriedByNativeSession,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { type AutomationLane } from '#/modules/Automation/stores';
import { AUTOMATION_SLEW_ALPHA, AUTOMATION_SLEW_EPSILON, slewStep } from '#/utils/automationSlew';

import { appliedAutomationBases } from './appliedAutomationBases';
import { automationState } from './automationState';
import { clampToDeclaredParameterRange } from './clampToDeclaredParameterRange';
import { deviceRuntimeParameterWriters } from './deviceRuntimeParameterWriters';
import { recordAppliedAutomationWrite } from './recordAppliedAutomationWrite';

import type { AutomationTick } from './beginAutomationTick';

export type ApplyDeviceParameterLaneInput = {
    tick: AutomationTick;
    lane: AutomationLane;
    device: Device;
    paramId: string;
    value: number;
};

type RuntimeDeviceParameterWriteInput = {
    runtimeWriter: NonNullable<ReturnType<typeof deviceRuntimeParameterWriters.read>>;
    carried: boolean;
    released: boolean;
    moved: boolean;
    deviceId: string;
    paramId: string;
    delivered: number;
    targetOwner: { trackId: string; deviceId: string };
};

type AutomatedValueWriteFacts = Pick<RuntimeDeviceParameterWriteInput, 'carried' | 'released' | 'moved'>;

type DeliveredDeviceParameter = {
    delivered: number;
    moved: boolean;
};

type DeliverDeviceParameterInput = {
    tick: AutomationTick;
    lane: AutomationLane;
    device: Device;
    paramId: string;
    value: number;
};

type WriteDeliveredDeviceParameterInput = {
    tick: AutomationTick;
    lane: AutomationLane;
    device: Device;
    paramId: string;
    targetOwner: { trackId: string; deviceId: string };
    delivered: number;
    moved: boolean;
};

function shouldWriteAutomatedValue({ carried, released, moved }: AutomatedValueWriteFacts): boolean {
    if (carried) {
        return released;
    }
    return moved;
}

function applyRuntimeDeviceParameterWrite(input: RuntimeDeviceParameterWriteInput): void {
    const { runtimeWriter, carried, released, moved, deviceId, paramId, delivered, targetOwner } = input;
    // A device whose module owns its runtime write (Fermenter) spells its
    // parameters differently on the engine, and its module translates them —
    // the same translation its panel applies. Runtime automation bypasses UI
    // state and persistence so the user's manual base and CRDT history remain
    // unchanged.
    const shouldWrite = shouldWriteAutomatedValue({ carried, released, moved });
    if (shouldWrite) {
        recordAppliedAutomationWrite(deviceId, paramId);
        runtimeWriter.write({ deviceId, paramId, value: delivered });
        return;
    }
    if (carried && moved) {
        recordAppliedAutomationWrite(deviceId, paramId);
        holdWebFallbackDeviceParam(
            targetOwner.trackId,
            targetOwner.deviceId,
            runtimeWriter.engineParameterName(paramId),
            delivered
        );
    }
}

function deliverDeviceParameter(input: DeliverDeviceParameterInput): DeliveredDeviceParameter {
    const { tick, lane, device, paramId, value } = input;
    let laneSlew = automationState.pluginParamSlew.get(lane.id);
    if (!laneSlew) {
        laneSlew = new Map<string, number>();
        automationState.pluginParamSlew.set(lane.id, laneSlew);
    }
    // #4741: the first tick a lane drives this device — entering
    // its scope on a clip-window opening, or the first tick after
    // load — has no previous value to glide from, so seeding it
    // from the target and gating on movement would write nothing:
    // a flat lane would sit on the manual value for ever. The
    // entry tick snaps to the target and writes it once, matching
    // the offline slew, whose first sample is the compiled
    // stream's opening value.
    const previousSlew = laneSlew.get(device.id);
    const enteredLaneScope = previousSlew === undefined;
    const seed = previousSlew ?? value;
    let slewed: number;
    if (tick.isDiscontinuity || enteredLaneScope) {
        slewed = value;
    } else {
        slewed = slewStep(seed, value, AUTOMATION_SLEW_ALPHA);
    }
    // Lane data is validated on load only for finiteness and
    // `maxValue >= minValue` — never against what it drives — so a
    // stored curve can ask for anything, and a linked lane applies
    // its scale *after* `getAutomationValueAtBeat` clamped to the
    // lane range, so even a well-formed lane can hand this a value
    // outside it. The declared range binds here just as it does on a
    // direct write: the descriptor's for a builtin device, the
    // instance's own published bounds for a hosted plugin.
    const smoothed = clampToDeclaredParameterRange(device, paramId, slewed);
    // The slew state stays in the *continuous* domain deliberately.
    // A parameter the descriptor declares `int`/`bool`/`choice` may
    // only be delivered as an integer, but rounding the value the
    // filter feeds itself puts a dead zone in the recurrence — at
    // α = 0.4, `slewStep(5, 6)` is 5.4, which rounds back to 5 for
    // ever — so a ride to engine index 6 would stall at 5. Filter
    // continuously, quantise once on the way out.
    laneSlew.set(device.id, smoothed);
    const delivered = quantiseDeviceParameterValue({
        deviceType: device.type,
        paramId,
        value: smoothed,
    });
    automationState.deliveredLanes.set(lane.id, {
        trackId: lane.trackId,
        deviceId: device.id,
        paramId,
        value: delivered,
    });
    // Record the applied value even when the dispatch below
    // is suppressed as sub-epsilon — the engine still holds this
    // value (within epsilon), so it is the correct base for the
    // modulation write that follows in this same tick. It is the
    // *delivered* value that is recorded: that is what the engine
    // actually holds once the parameter is stepped.
    let appliedByParameter = appliedAutomationBases.get(device.id);
    if (!appliedByParameter) {
        appliedByParameter = new Map<string, number>();
        appliedAutomationBases.set(device.id, appliedByParameter);
    }
    appliedByParameter.set(paramId, delivered);
    // A stepped parameter's filter keeps moving long after the
    // delivered integer has stopped changing, so the sub-epsilon
    // gate alone would re-send an identical index to the worklet on
    // every tick of the glide. Suppressing a repeat is the same rule
    // the epsilon gate already states — do not write a value the
    // engine is already holding — read on the delivered domain. For
    // a `float` parameter `delivered === smoothed` and
    // `previousDelivered === prev`, so this changes nothing there.
    //
    // Known cost, deliberately accepted: this widens the window in
    // which a *foreign* write to the same parameter goes
    // un-re-asserted. The slew cannot strand a value — at α = 0.4 it
    // clears AUTOMATION_SLEW_EPSILON within two ticks of any real movement — but
    // `pluginParamSlew` is only dropped on a gate edge or an
    // AutoMatch release, never on a device reload or a bypass
    // toggle, so on a slow ramp across an index a value another
    // writer clobbered can stay clobbered for roughly a second
    // rather than ~10 ms. Closing that means clearing the slew on
    // those two events, which is a scheduler-lifecycle change and
    // not part of this one.
    const previousDelivered = quantiseDeviceParameterValue({
        deviceType: device.type,
        paramId,
        value: seed,
    });
    let moved = true;
    if (!tick.isDiscontinuity && !enteredLaneScope) {
        moved = Math.abs(smoothed - seed) > AUTOMATION_SLEW_EPSILON && delivered !== previousDelivered;
    }
    return { delivered, moved };
}

function writeDeliveredDeviceParameter(input: WriteDeliveredDeviceParameterInput): void {
    const { tick, lane, device, paramId, targetOwner, delivered, moved } = input;
    const released = tick.takeBypassReleaseEdge(device.id, device.bypassed);
    // A device the native session carries has its parameters
    // stamped on the audio thread from the engine's own queue,
    // block-accurately and ahead of the playhead — a hosted plugin
    // (#3568) and a built-in the engine builds a body for (#3893)
    // alike. Sending the same parameter down the full door as well
    // would double-drive that one body, and the tick-grid write
    // would land late enough to undo a stamp that was already
    // correct.
    //
    // The release from bypass is the one write a carried device
    // still owes, and it is forced past the gate above: the engine
    // discards a stamp due at a bypassed effect, so the body
    // resumes holding whatever it held before, and the curve may sit
    // still for a long time before it stamps again. Renderer IPC is
    // ordered, so this write lands after the bypass release itself.
    //
    // A carried built-in owes one more thing than a hosted plugin
    // does: its Web Audio node is the strip's fallback carrier the
    // moment Stop reopens the gate, so `holdWebFallbackDeviceParam`
    // keeps that node on the curve while the engine owns the sound.
    // It writes nothing for a hosted plugin, whose Web Audio path is
    // IPC to the very instance being stamped.
    const carried = isDeviceCarriedByNativeSession(lane.trackId, device.id, 'signal-path');
    const runtimeWriter = deviceRuntimeParameterWriters.read('applyAutomation', device.type);
    if (runtimeWriter !== null) {
        applyRuntimeDeviceParameterWrite({
            runtimeWriter,
            carried,
            released,
            moved,
            deviceId: device.id,
            paramId,
            delivered,
            targetOwner,
        });
        return;
    }
    if (shouldWriteAutomatedValue({ carried, released, moved })) {
        recordAppliedAutomationWrite(device.id, paramId);
        updateDeviceParam(targetOwner.trackId, targetOwner.deviceId, paramId, delivered);
    } else if (carried && moved) {
        recordAppliedAutomationWrite(device.id, paramId);
        holdWebFallbackDeviceParam(targetOwner.trackId, targetOwner.deviceId, paramId, delivered);
    }
}

export function applyDeviceParameterLane(input: ApplyDeviceParameterLaneInput): void {
    const { tick, lane, device, paramId, value } = input;
    const targetOwner = resolveEligibleDeviceWriteTarget(device.id);
    if (targetOwner.status !== 'eligible' || targetOwner.trackId !== lane.trackId) {
        return;
    }
    const delivered = deliverDeviceParameter({ tick, lane, device, paramId, value });
    writeDeliveredDeviceParameter({
        tick,
        lane,
        device,
        paramId,
        targetOwner,
        delivered: delivered.delivered,
        moved: delivered.moved,
    });
}
