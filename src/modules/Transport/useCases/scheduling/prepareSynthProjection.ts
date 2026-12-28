import { trackStore } from '#/modules/Arrangement/stores';
import { builtinSynthVoice, isBuiltinSynthDevice } from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';

import { createWindowProjections } from './createWindowProjections';

function hasSynthAutomation(
    trackId: string,
    deviceId: string,
    lanes: NonNullable<typeof automationStore.value>['lanes']
): boolean {
    if (lanes.some((lane) => lane.trackId === trackId)) {
        return true;
    }
    return (
        modulationStore.value?.modulators.some((modulator) =>
            modulator.mappings.some(
                (mapping) => mapping.targetTrackId === trackId && mapping.targetDeviceId === deviceId
            )
        ) ?? false
    );
}

export function prepareSynthProjection(trackId: string, deviceId: string) {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return null;
    }
    const track = tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        return null;
    }
    const device = track.devices.find((candidate) => candidate.id === deviceId);
    if (!device || device.bypassed || !isBuiltinSynthDevice(device.type)) {
        return null;
    }

    const lanes = automationStore.value?.lanes ?? [];
    if (!hasSynthAutomation(trackId, deviceId, lanes)) {
        return null;
    }

    const voice = builtinSynthVoice.read('prepareSynthProjection');
    const projection = createWindowProjections(voice, lanes, tracks)(track, device);
    if (!projection) {
        return null;
    }
    return { voice, projection, lanes };
}
