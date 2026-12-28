import { type builtinSynthVoice } from '#/modules/AudioEngine/useCases';

import { readSynthOnsetParams } from './createSynthAutomationWindow';
import { prepareSynthProjection } from './prepareSynthProjection';

type SynthParams = ReturnType<ReturnType<typeof builtinSynthVoice.read>['getSynthParamsFromDevices']>;

export function prepareLiveSynthOnset(trackId: string, deviceId: string, storedParams: SynthParams) {
    const prepared = prepareSynthProjection(trackId, deviceId);
    if (!prepared) {
        return null;
    }
    return (beat: number) => readSynthOnsetParams(prepared.projection, storedParams, beat);
}
