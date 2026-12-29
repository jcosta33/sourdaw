import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { type AutomationRecordingPolicy } from '#/modules/Automation/events';
import { recordAutomationValue } from '#/modules/Automation/useCases';
import { captureGestureBeat, transportStore } from '#/modules/Transport/stores';

import { clampDeviceParameterValue, isInternalDeviceParameter } from '../../../models/DeviceParameterLaw';
import { derivedDeviceParameterValue } from '../../../models/LinkedParametersByDeviceType';
import {
    applyLinkedParameterWrites,
    hasContradictoryLinkedWritePolicy,
    type LinkedParameterPlan,
    type LinkedParameterReplay,
    planLinkedParameterWrites,
} from '../../../models/LinkedParameterWrites';
import { getTrackState } from '../../../repositories/track/getTrackState';
import { updateTrack } from '../../../repositories/track/updateTrack';
import { resolveEligibleDeviceWriteTarget } from '../../../stores/resolveEligibleDeviceWriteTarget';
import { type AutomationMode, type Track } from '../../../stores/trackStore';
import { getDeviceAutomationUnavailableReason } from '../../getDeviceAutomationUnavailableReason';

const RECORDING_MODES: ReadonlySet<AutomationMode> = new Set(['write', 'touch', 'latch']);

type SetDeviceParameterOptions = {
    /** Runtime gesture sample; canonical parameter values change only on commit. */
    transient?: boolean;
    siblingPreviews?: ReadonlyMap<string, number>;
    deleteParameter?: boolean;
    /** A recorded undo or redo's values for the parameters set along with this one. */
    linkedValues?: LinkedParameterReplay;
    /** True leaves the parameters it sets along untouched in project truth. */
    skipLinkedParameters?: boolean;
    /** A replayed skipped write restores its saved linked engine values without moving project truth. */
    restoreSkippedLinkedEngineValues?: boolean;
    projectOnly?: boolean;
    /**
     * Independent of `projectOnly`: a suppressed write still reaches the audio
     * engine, it just is not a gesture and so opens no recording pass.
     */
    automationRecordingPolicy?: AutomationRecordingPolicy;
    /** Identifies the transient producer that may later restore this runtime write. */
    runtimeOwner?: symbol;
    /** Identifies the recording producer that may release its latest Touch sample. */
    automationRecordingOwner?: symbol;
};

function shouldRecordAutomationGesture({
    isPlaying,
    options,
    paramId,
    target,
    track,
}: {
    isPlaying: boolean | undefined;
    options: SetDeviceParameterOptions;
    paramId: string;
    target: { deviceId: string };
    track: { automationMode: AutomationMode; devices: Track['devices'] };
}): boolean {
    return (
        !options.projectOnly &&
        options.automationRecordingPolicy !== 'suppressed' &&
        isPlaying === true &&
        RECORDING_MODES.has(track.automationMode) &&
        !getDeviceAutomationUnavailableReason(`${target.deviceId}:${paramId}`, track.devices)
    );
}

/** The value the engine is given for this write of `paramId`, or for its removal. */
function engineValueForWrite({
    device,
    options,
    paramId,
    value,
}: {
    device: Track['devices'][number];
    options: SetDeviceParameterOptions;
    paramId: string;
    value: number;
}): number {
    if (!options.deleteParameter) {
        return value;
    }
    // A removed value that another parameter sets goes back to what that one derives.
    return derivedDeviceParameterValue(device.type, paramId, device.parameterValues) ?? value;
}

function writeToEngine({
    device,
    linked,
    options,
    paramId,
    target,
    value,
}: {
    device: Track['devices'][number];
    linked: LinkedParameterPlan;
    options: SetDeviceParameterOptions;
    paramId: string;
    target: { trackId: string; deviceId: string };
    value: number;
}): void {
    // Update audio engine (non-blocking)
    const runtimeOwner: [] | [symbol] = options.runtimeOwner === undefined ? [] : [options.runtimeOwner];
    const engine = engineValueForWrite({ device, options, paramId, value });
    // The values set along go after the parameter, which makes the engine derive its own.
    for (const write of [{ paramId, engine }, ...linked.writes]) {
        updateDeviceParam(target.trackId, target.deviceId, write.paramId, write.engine, ...runtimeOwner);
    }
}

function planLinkedParametersForWrite(
    device: Track['devices'][number],
    paramId: string,
    value: number,
    options: SetDeviceParameterOptions
): LinkedParameterPlan {
    return planLinkedParameterWrites({
        device,
        paramId,
        value,
        deleteParameter: options.deleteParameter,
        replay: options.linkedValues,
        transient: options.transient,
        siblingPreviews: options.siblingPreviews,
        skipLinkedParameters: options.skipLinkedParameters,
    });
}

function planSkippedLinkedEngineWrites(
    device: Track['devices'][number],
    paramId: string,
    value: number,
    options: SetDeviceParameterOptions
): LinkedParameterPlan {
    // Saved targets stay as project truth; unsaved targets derive from the source after this write.
    const planned = planLinkedParameterWrites({
        device,
        paramId,
        value,
        deleteParameter: options.deleteParameter,
        replay: {},
    });
    return { writes: planned.writes, changesProject: false };
}

type EngineLinkedWriteInput = {
    device: Track['devices'][number];
    paramId: string;
    value: number;
    options: SetDeviceParameterOptions;
    linked: LinkedParameterPlan;
};

function planEngineLinkedParameters({
    device,
    paramId,
    value,
    options,
    linked,
}: EngineLinkedWriteInput): LinkedParameterPlan {
    if (options.skipLinkedParameters === true && options.restoreSkippedLinkedEngineValues === true) {
        return planSkippedLinkedEngineWrites(device, paramId, value, options);
    }
    return linked;
}

function assertLinkedWritePolicy(options: SetDeviceParameterOptions): void {
    if (hasContradictoryLinkedWritePolicy(options)) {
        throw new Error('setDeviceParameter cannot skip linked parameters while carrying linkedValues');
    }
}

export function setDeviceParameter(
    deviceId: string,
    paramId: string,
    value: number,
    options: SetDeviceParameterOptions = {}
): boolean {
    assertLinkedWritePolicy(options);
    if (options.transient && (options.projectOnly || options.deleteParameter)) {
        return false;
    }

    // Guard against invalid values that could crash the audio engine
    if (!Number.isFinite(value)) {
        return false;
    }

    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return false;
    }

    const state = getTrackState();
    if (!state) {
        return false;
    }

    const track = state.tracks.find((candidate) => candidate.id === target.trackId);
    if (!track) {
        return false;
    }

    const targetDevice = track.devices.find((candidate) => candidate.id === target.deviceId);
    if (!targetDevice) {
        return false;
    }
    if (isInternalDeviceParameter({ deviceType: targetDevice.type, paramId })) {
        return false;
    }

    // The declared range is enforced here rather than trusted upstream. This is
    // the door every direct write comes through — a knob, a model action, MIDI
    // learn, an undo — and none of them checked. `Number.isFinite` above was the
    // only guard the whole path carried, so a control declared 0..1 could be
    // driven to any finite number, leaving the engine's own fallbacks to decide
    // what that meant.
    const clamped = clampDeviceParameterValue({ deviceType: targetDevice.type, paramId, value });

    const linked = planLinkedParametersForWrite(targetDevice, paramId, clamped, options);
    const engineLinked = planEngineLinkedParameters({
        device: targetDevice,
        paramId,
        value: clamped,
        options,
        linked,
    });

    if (!options.projectOnly) {
        writeToEngine({ device: targetDevice, linked: engineLinked, options, paramId, target, value: clamped });
    }

    if (!options.transient) {
        // Update only the affected track's store state (not all tracks)
        updateTrack(target.trackId, (currentTrack) => ({
            ...currentTrack,
            devices: currentTrack.devices.map((device) => {
                if (device.id !== target.deviceId) {
                    return device;
                }

                const parameterValues = { ...device.parameterValues };
                if (options.deleteParameter) {
                    delete parameterValues[paramId];
                } else {
                    parameterValues[paramId] = clamped;
                }
                applyLinkedParameterWrites(parameterValues, linked);

                return {
                    ...device,
                    parameterValues,
                };
            }),
        }));
    }

    // Record automation if playing in a recording mode, unless this write
    // declares itself a static edit rather than a gesture. The beat comes from
    // the moving playback clock, not the transport store: during playback the
    // store holds the beat playback started at, so stamping from it lands a
    // knob ride at the start beat (#3799). This call is synchronous from the
    // gesture, so the capture answers for the event's own instant.
    const transport = transportStore.value;
    if (shouldRecordAutomationGesture({ isPlaying: transport?.isPlaying, options, paramId, target, track })) {
        const recordingOwner: [] | [symbol] =
            options.automationRecordingOwner === undefined ? [] : [options.automationRecordingOwner];
        recordAutomationValue(
            target.trackId,
            `${target.deviceId}:${paramId}`,
            clamped,
            captureGestureBeat(),
            ...recordingOwner
        );
    }

    return true;
}
