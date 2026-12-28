import { trackStore } from '#/modules/Arrangement/stores';
import { builtinSynthVoice, isBuiltinSynthDevice } from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';

import { createWindowProjections, readSynthOnsetParams } from './createSynthAutomationWindow';

type SynthParams = ReturnType<ReturnType<typeof builtinSynthVoice.read>['getSynthParamsFromDevices']>;

export function prepareLiveSynthOnset(trackId: string, deviceId: string, storedParams: SynthParams) {
    const tracks = trackStore.value?.tracks;
    const track = tracks?.find((candidate) => candidate.id === trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (!tracks || !track || !device || device.bypassed || !isBuiltinSynthDevice(device.type)) {
        return null;
    }

    const lanes = automationStore.value?.lanes ?? [];
    const hasLane = lanes.some((lane) => lane.trackId === trackId);
    const hasMapping = modulationStore.value?.modulators.some((modulator) =>
        modulator.mappings.some((mapping) => mapping.targetTrackId === trackId && mapping.targetDeviceId === deviceId)
    );
    if (!hasLane && !hasMapping) {
        return null;
    }

    const voice = builtinSynthVoice.read('prepareLiveSynthOnset');
    const projection = createWindowProjections(voice, lanes, tracks)(track, device);
    if (!projection) {
        return null;
    }
    return (beat: number) => readSynthOnsetParams(projection, storedParams, beat);
}
