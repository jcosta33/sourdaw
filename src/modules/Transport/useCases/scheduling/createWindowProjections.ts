import { type trackStore } from '#/modules/Arrangement/stores';
import { type builtinSynthVoice, isBuiltinSynthDevice } from '#/modules/AudioEngine/useCases';
import { type automationStore } from '#/modules/Automation/stores';
import {
    buildOfflineModulatorPlans,
    getAutomationValueAtBeat,
    isRecordingAutomation,
} from '#/modules/Automation/useCases';
import { type BuiltinSynthAutomation, projectBuiltinSynthAutomation } from '#/utils/builtinSynthAutomation';

import { clampToDeclaredParameterRange } from './applyAutomation/clampToDeclaredParameterRange';
import { deviceAcceptsAutomationParameter } from './applyAutomation/deviceAcceptsAutomationParameter';
import { type HeldSynthVoice } from './heldSynthVoiceState';

type SchedulerTrack = NonNullable<(typeof trackStore)['value']>['tracks'][number];
type SchedulerDevice = SchedulerTrack['devices'][number];
type SchedulerLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];
type BuiltinSynthVoicePort = ReturnType<typeof builtinSynthVoice.read>;
type ValueAt = Parameters<HeldSynthVoice['advance']>[0]['valueAt'];

type ProjectDeviceSynthAutomationInput = {
    voice: BuiltinSynthVoicePort;
    track: SchedulerTrack;
    device: SchedulerDevice;
    lanes: readonly SchedulerLane[];
    modulators: ReturnType<typeof buildOfflineModulatorPlans>;
};

function projectDeviceSynthAutomation({
    voice,
    track,
    device,
    lanes,
    modulators,
}: ProjectDeviceSynthAutomationInput): BuiltinSynthAutomation | null {
    // A key the device no longer stores reads as the synth's default for it.
    const stored = voice.getSynthParamsFromDevices([device]);
    return projectBuiltinSynthAutomation({
        trackId: track.id,
        automationMode: track.automationMode,
        devices: track.devices,
        synthDeviceId: device.id,
        clips: track.clips,
        lanes,
        modulators,
        evaluateAutomationValue: getAutomationValueAtBeat,
        acceptsParameter: deviceAcceptsAutomationParameter,
        clampValue: (parameterId, value) => clampToDeclaredParameterRange(device, parameterId, value),
        isAutomationRecording: isRecordingAutomation,
        // Only the synth's automatable parameters are read, all of them numbers.
        baseValue: (parameterId) => stored[parameterId as Parameters<ValueAt>[0]],
    });
}

/** One projection per device for the window, so every voice on a device reads the same one. */
export function createWindowProjections(
    voice: BuiltinSynthVoicePort,
    lanes: readonly SchedulerLane[],
    tracks: readonly SchedulerTrack[]
): (track: SchedulerTrack, device: SchedulerDevice) => BuiltinSynthAutomation | null {
    const projections = new Map<SchedulerDevice, BuiltinSynthAutomation | null>();
    let plansByTrack: Map<string, Map<string, ReturnType<typeof buildOfflineModulatorPlans>>> | undefined;
    function plansFor(track: SchedulerTrack, device: SchedulerDevice) {
        if (!plansByTrack) {
            plansByTrack = new Map();
            for (const plan of buildOfflineModulatorPlans({ tracks })) {
                if (!plan.canModulate || !isBuiltinSynthDevice(plan.deviceType)) {
                    continue;
                }
                let devices = plansByTrack.get(plan.targetTrackId);
                if (!devices) {
                    devices = new Map();
                    plansByTrack.set(plan.targetTrackId, devices);
                }
                const plans = devices.get(plan.deviceId) ?? [];
                plans.push(plan);
                devices.set(plan.deviceId, plans);
            }
        }
        return plansByTrack.get(track.id)?.get(device.id) ?? [];
    }
    return (track, device) => {
        let projection = projections.get(device);
        if (projection === undefined) {
            const modulators = plansFor(track, device);
            const hasLane = lanes.some((lane) => lane.trackId === track.id);
            const hasMapping = modulators.length > 0;
            projection = null;
            if (hasLane || hasMapping) {
                projection = projectDeviceSynthAutomation({ voice, track, device, lanes, modulators });
            }
            projections.set(device, projection);
        }
        return projection;
    };
}
