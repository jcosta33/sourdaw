import type { builtinSynthVoice } from '#/modules/AudioEngine/useCases';

type SynthParams = ReturnType<ReturnType<typeof builtinSynthVoice.read>['getSynthParamsFromDevices']>;
type PrepareLiveSynthOnset = (
    trackId: string,
    deviceId: string,
    storedParams: SynthParams
) => ((beat: number) => SynthParams | null) | null;

let configured: PrepareLiveSynthOnset | null = null;

export function prepareLiveSynthOnset(trackId: string, deviceId: string, storedParams: SynthParams) {
    if (configured === null) {
        throw new Error(
            'prepareLiveSynthOnset: no port is registered; call registerLiveMidiInputPorts() in src/app/registerLiveMidiInputPorts.ts'
        );
    }
    return configured(trackId, deviceId, storedParams);
}

export function setLiveSynthOnsetPort(port: PrepareLiveSynthOnset): void {
    configured = port;
}
