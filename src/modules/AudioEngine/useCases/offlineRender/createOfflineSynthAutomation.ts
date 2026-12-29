import { type Track } from '#/modules/Arrangement/stores';
import { type automationStore } from '#/modules/Automation/stores';
import { type buildOfflineModulatorPlans } from '#/modules/Automation/useCases';
import { projectBuiltinSynthAutomation } from '#/utils/builtinSynthAutomation';

import { createExportError } from '../../errors/ExportError';
import { type BuiltinSynthVoice } from '../../models/BuiltinSynthVoice';
import { type OfflineDeviceAutomationLaw } from '../../repositories/offlineScheduler/automationScheduling';
import { type OfflineAutomationValueEvaluator } from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import {
    type OfflineBeatAtSecondsFromAnchor,
    type OfflinePpqEndpointProjector,
} from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { isBuiltinSynthDevice } from '../deviceCapabilities/isBuiltinSynthDevice';

type AutomatedNoteInput = Parameters<BuiltinSynthVoice['scheduleAutomatedNote']>[0];
type SynthVoiceAdvance = ReturnType<BuiltinSynthVoice['scheduleAutomatedNote']>['advance'];
type ValueAt = Parameters<SynthVoiceAdvance>[0]['valueAt'];
type SynthAutomationLane = NonNullable<(typeof automationStore)['value']>['lanes'][number];

type CreateOfflineSynthAutomationInput = {
    track: Track;
    lanes: readonly SynthAutomationLane[];
    modulators: ReturnType<typeof buildOfflineModulatorPlans>;
    /** The stored settings, or null for a track the built-in synth does not voice. */
    params: AutomatedNoteInput['params'] | null;
    includeAutomation: boolean;
    deviceParameterLaw: OfflineDeviceAutomationLaw;
    evaluateAutomationValue: OfflineAutomationValueEvaluator | null;
    beatAtSecondsFromAnchor: OfflineBeatAtSecondsFromAnchor | null | undefined;
    changes: Parameters<OfflinePpqEndpointProjector>[0]['changes'];
    defaultTempo: number;
    /** Where the render's time 0 stands on the timeline, as the note starts are placed against it. */
    regionStartSeconds: number;
    compensationDelaySeconds: number;
    sampleRate: number;
};

type FollowedSynthNote = Pick<AutomatedNoteInput, 'followedParams'> & { valueAt: ValueAt };

/**
 * One track's automation on its built-in synth in a render: what drives a note spanning these beats, and
 * what it reads. The lane rule is the one live playback follows; null means the note plays as stored.
 */
export function createOfflineSynthAutomation({
    track,
    lanes,
    modulators,
    params,
    includeAutomation,
    deviceParameterLaw,
    evaluateAutomationValue,
    beatAtSecondsFromAnchor,
    changes,
    defaultTempo,
    regionStartSeconds,
    compensationDelaySeconds,
    sampleRate,
}: CreateOfflineSynthAutomationInput): (startBeat: number, endBeat: number) => FollowedSynthNote | null {
    const synth = track.devices.find((device) => isBuiltinSynthDevice(device.type));
    if (!params || !includeAutomation || !synth) {
        return () => null;
    }
    const projection = projectBuiltinSynthAutomation({
        trackId: track.id,
        automationMode: track.automationMode,
        devices: track.devices,
        synthDeviceId: synth.id,
        clips: track.clips,
        lanes,
        modulators,
        evaluateAutomationValue: evaluateAutomationValue ?? (() => null),
        acceptsParameter: (device, parameterId) =>
            deviceParameterLaw.acceptsAutomation({ deviceId: device.id, deviceType: device.type, parameterId }),
        clampValue: (parameterId, value) =>
            deviceParameterLaw.clampValue({
                deviceId: synth.id,
                deviceType: synth.type,
                paramId: parameterId,
                value,
            }),
        // Only the synth's automatable parameters are read, all of them numbers.
        baseValue: (parameterId) => params[parameterId as Parameters<ValueAt>[0]],
    });

    return (startBeat, endBeat) => {
        const parameters = projection?.parametersForNote(startBeat, endBeat);
        if (!projection || !parameters || parameters.followedParams.size === 0) {
            return null;
        }
        const { laneParams, followedParams } = parameters;
        // Playing the stored settings instead would export a take the musician never heard.
        if ((laneParams.size > 0 && !evaluateAutomationValue) || !beatAtSecondsFromAnchor) {
            throw createExportError('The automation on the built-in synth cannot be read for this render');
        }
        // The voice reads every parameter at one point before the next, so one inversion serves them all.
        let read: { time: number; beat: number } | undefined;
        return {
            followedParams,
            valueAt: (param, time) => {
                if (read?.time !== time) {
                    // Note and region starts are whole samples, so a beat's own sample can land up to half a
                    // sample before it. Reading half a sample later counts a point on that beat, as live does.
                    const seconds = regionStartSeconds + time - compensationDelaySeconds + 0.5 / sampleRate;
                    read = { time, beat: beatAtSecondsFromAnchor(changes, 0, seconds, defaultTempo) };
                }
                const base = laneParams.has(param) ? projection.valueAtBeat(param, read.beat) : params[param];
                return projection.modulatedValueAtBeat(param, read.beat, base);
            },
        };
    };
}
