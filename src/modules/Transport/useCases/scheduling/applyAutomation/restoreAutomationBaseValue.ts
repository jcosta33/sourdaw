import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { keptLinkedDeviceParameterValues, quantiseDeviceParameterValue } from '#/modules/Arrangement/useCases';
import {
    holdWebFallbackDeviceParam,
    isDeviceCarriedByNativeSession,
    scheduleSendAutomation,
    scheduleTrackGain,
    scheduleTrackPan,
    scheduleTrackVcaMultiplier,
    updateDeviceParam,
    updateDeviceParameters,
} from '#/modules/AudioEngine/useCases';
import { getSendAutomationBusId } from '#/modules/Automation/useCases';
import {
    getDeviceAutomationParameterId,
    resolveDeviceAutomationTargetIndex,
    UNRESOLVED_DEVICE_AUTOMATION_TARGET,
} from '#/utils/automationDeviceTarget';

import { deviceAcceptsAutomationParameter } from './deviceAcceptsAutomationParameter';
import { deviceRuntimeParameterWriters } from './deviceRuntimeParameterWriters';
import { reassertSurvivingCompoundAutomation } from './reassertSurvivingCompoundAutomation';

type RestoreTargetDevice = {
    id: string;
    type: string;
    parameterValues: Record<string, number>;
    externalInstanceId?: string;
};

type RestoreTargetTrack = {
    kind?: string;
    disabled?: boolean;
    gain: number;
    pan: number;
    devices: RestoreTargetDevice[];
    sends?: Array<{ busId: string; level: number; preFader: boolean }>;
    // The persisted MIDI-FX strip is the refused input shape (#4789): nothing
    // consumes its parameter values, so the restore loop below must not read it.
    midiFx?: ReadonlyArray<{ id: string; type: string; parameterValues: Record<string, number> }>;
};

type RestoreBase = {
    lane: { trackId: string; parameterId: string };
    track: RestoreTargetTrack;
    /** Engine time the value should land at — `now + the track's compensation`. */
    landTime: number;
    /** Per-member landing time for VCA tracks, using each member's PDC delay. */
    memberLandTime?: (memberId: string) => number;
    /** Receives a VCA track id whose gain base was restored this tick so `applyVcaGains` skips it. */
    gainAutomationTrackIds?: Set<string>;
};

type LinkedRelease = {
    defer: (restore: () => void) => void;
    readValue: (
        deviceId: string,
        paramId: string
    ) => { source: 'automation' | 'modulation'; value: number } | undefined;
    recordModulation: (deviceId: string, paramId: string) => void;
};

export type RestoreAutomationBaseValueInput = RestoreBase &
    (
        | { compoundOnly: { onDeferred: () => void }; linkedRelease: LinkedRelease }
        | { compoundOnly?: never; linkedRelease?: LinkedRelease }
    );

/**
 * Whether a lane's target parameter has a base on this device to restore.
 *
 * For a builtin device this is the apply path's acceptance law: a lane that may
 * not drive a parameter may not restore it either.
 *
 * A hosted external plugin declines deliberately, and the refusal is the
 * contract rather than a gap. Such a plugin has no separate manual base to go
 * back to: its `parameterValues` stay empty, its opaque state chunk *is* the
 * value, and `captureExternalPluginStates` reads that chunk live at save — so
 * the setting a ride left in the plugin is exactly the setting the project
 * persists, and what is heard is what is stored. Established hosts behave the
 * same way; deleting a Live envelope leaves the parameter where the envelope
 * left it. The store snapshot's `value` is deliberately not used as a stand-in
 * base: snapshots refresh on menu-open at arbitrary times, so restoring one
 * would jump the parameter to whatever the plugin happened to report mid-ride.
 */
function acceptsRestorableAutomationParameter(
    device: { type: string; parameterValues: Record<string, number>; externalInstanceId?: string },
    id: string
): boolean {
    return device.externalInstanceId === undefined && deviceAcceptsAutomationParameter(device, id);
}

/**
 * Write a lane's target parameter back to its manual (persisted) value.
 *
 * Called once, on the tick a lane stops driving because the track's
 * `automationMode` went to `'off'` or the lane was disabled. Skipping a lane
 * only stops *writing* it; the engine keeps whatever the ride last pushed, so
 * switching a mid-ride lane to 'off' used to strand the parameter wherever the
 * automation left it. Standard 'off' semantics play the static value, which is
 * what this restores.
 *
 * The base is read from the same project truth the UI edits: `track.gain` /
 * `track.pan` for the fader families, and the device's own `parameterValues`
 * entry for everything else. Device eligibility is re-checked
 * exactly as the drive path checks it, so a restore never writes to a device
 * another track owns.
 *
 * One family is deliberately left where the ride put it: a parameter on a hosted
 * external plugin, which owns its own value and has no separate manual base in
 * project truth. See `acceptsRestorableAutomationParameter` above for why that is
 * the contract and not an omission.
 *
 * gain/pan/send land as a-rate ramps, so those restores are smooth. Device
 * parameters reach their DSP by worklet message and step to the base in one
 * tick — 'off' is a discrete state change, not a glide, and the AutoMatch ramp
 * is the touch-release path. MIDI-FX parameters are not automation targets
 * (#4789): no processing consumes their values, so nothing drives them and
 * nothing restores them.
 */
function restoreTrackGainBaseValue({
    lane,
    track,
    landTime,
    memberLandTime,
    gainAutomationTrackIds,
}: RestoreAutomationBaseValueInput): void {
    if (track.kind !== 'vca') {
        // Dedicated `vcaGainNode` applies VCA scaling post-fader, so the track
        // fader restores its own raw base gain directly.
        scheduleTrackGain(lane.trackId, track.gain, landTime);
        return;
    }
    const multiplier = track.disabled ? 1 : track.gain;
    for (const member of trackStore.value?.tracks ?? []) {
        if (member.kind !== 'vca' && member.vcaGroupId === lane.trackId) {
            scheduleTrackVcaMultiplier(member.id, multiplier, memberLandTime ? memberLandTime(member.id) : landTime);
        }
    }
    gainAutomationTrackIds?.add(lane.trackId);
}

export function restoreAutomationBaseValue(input: RestoreAutomationBaseValueInput): void {
    const { lane, track, landTime } = input;
    if (input.compoundOnly) {
        restoreDeviceAutomationBaseValue(input);
        return;
    }
    if (lane.parameterId === 'gain') {
        restoreTrackGainBaseValue(input);
        return;
    }

    if (lane.parameterId === 'pan') {
        // track.pan is already the canonical −50..50 the engine accepts.
        scheduleTrackPan(lane.trackId, track.pan, landTime);
        return;
    }

    const sendBusId = getSendAutomationBusId(lane.parameterId);
    if (sendBusId !== null) {
        const send = track.sends?.find((candidate) => candidate.busId === sendBusId);
        if (send) {
            scheduleSendAutomation(lane.trackId, sendBusId, send.level, landTime);
        }
        return;
    }

    restoreDeviceAutomationBaseValue(input);
}

function restoreLeaf({
    input,
    device,
    paramId,
    trackId,
    delivered,
}: {
    input: RestoreAutomationBaseValueInput;
    device: RestoreTargetDevice;
    paramId: string;
    trackId: string;
    delivered: number;
}): void {
    const active = input.linkedRelease?.readValue(device.id, paramId);
    const value = active?.value ?? delivered;
    const runtimeWriter = deviceRuntimeParameterWriters.read('restoreAutomationBaseValue', device.type);
    if (active && isDeviceCarriedByNativeSession(trackId, device.id, 'signal-path')) {
        holdWebFallbackDeviceParam(trackId, device.id, runtimeWriter?.engineParameterName(paramId) ?? paramId, value);
        return;
    }
    if (runtimeWriter !== null) {
        runtimeWriter.write({ deviceId: device.id, paramId, value });
        return;
    }
    updateDeviceParam(trackId, device.id, paramId, value);
}

function restoreDeviceAutomationBaseValue(input: RestoreAutomationBaseValueInput): void {
    const { lane, track } = input;
    const deviceIndex = resolveDeviceAutomationTargetIndex(
        lane.parameterId,
        track.devices,
        acceptsRestorableAutomationParameter
    );

    if (deviceIndex >= 0) {
        const device = track.devices[deviceIndex]!;
        const paramId = getDeviceAutomationParameterId(lane.parameterId);
        if (!paramId) {
            return;
        }
        const targetOwner = resolveEligibleDeviceWriteTarget(device.id);
        if (targetOwner.status !== 'eligible' || targetOwner.trackId !== lane.trackId) {
            return;
        }
        const baseValue = device.parameterValues[paramId];
        if (baseValue === undefined) {
            return;
        }
        // A restore is a delivery, so it carries the delivery law. The stored
        // base is not guaranteed integral even for a parameter the descriptor
        // declares stepped — `setDeviceParameter` clamps and never rounds, and a
        // MIDI CC arrives already scaled across the declared span (CC 64 on
        // `bacteria/bitDepth` persists 12.59). Without this, a lane that had been
        // delivering integers handed the worklet a fractional index back on the
        // one tick it stopped driving — an audible discontinuity precisely at the
        // driving → not-driving edge.
        //
        // `device.parameterValues` is deliberately left alone: rounding project
        // truth is the failure this whole change is drawn to avoid.
        const delivered = quantiseDeviceParameterValue({ deviceType: device.type, paramId, value: baseValue });
        const linked = keptLinkedDeviceParameterValues(device, paramId);
        if (linked) {
            const sourceParamId = paramId;
            const linkedValues = linked;
            const sourceDeviceId = device.id;
            const { trackId, deviceId } = targetOwner;

            function restore(): void {
                const activeSource = input.linkedRelease?.readValue(sourceDeviceId, sourceParamId);
                if (activeSource !== undefined) {
                    if (input.compoundOnly && activeSource.source === 'automation') {
                        reassertSurvivingCompoundAutomation({
                            trackId,
                            deviceId,
                            sourceParamId,
                            sourceValue: activeSource.value,
                            linkedValues,
                            linkedRelease: input.linkedRelease,
                        });
                    }
                    return;
                }
                const values: [string, number][] = [[sourceParamId, delivered]];
                const modulationLeaves: string[] = [];
                for (const [linkedId, entry] of Object.entries(linkedValues)) {
                    const read = input.linkedRelease?.readValue(sourceDeviceId, linkedId);
                    const value = read?.value ?? entry.value;
                    if (read?.source === 'modulation') {
                        modulationLeaves.push(linkedId);
                    }
                    if (value !== null) {
                        values.push([linkedId, value]);
                    }
                }
                updateDeviceParameters(trackId, deviceId, values);
                for (const linkedId of modulationLeaves) {
                    input.linkedRelease?.recordModulation(sourceDeviceId, linkedId);
                }
            }
            if (input.linkedRelease) {
                input.linkedRelease.defer(restore);
                input.compoundOnly?.onDeferred();
            } else {
                restore();
            }
            return;
        }
        if (input.compoundOnly) {
            return;
        }
        const trackId = targetOwner.trackId;
        const sourceParamId = paramId;
        function restore(): void {
            restoreLeaf({ input, device, paramId: sourceParamId, trackId, delivered });
        }
        if (input.linkedRelease) {
            input.linkedRelease.defer(restore);
        } else {
            restore();
        }
        return;
    }

    if (deviceIndex === UNRESOLVED_DEVICE_AUTOMATION_TARGET) {
        return;
    }

    // A bare parameter id that resolved no device names no drivable target.
    // It used to fall through to a MIDI-FX restore here, but MIDI-FX
    // parameters are not automation targets (#4789): nothing consumes their
    // values, so nothing drives them and there is no base worth restoring.
}
