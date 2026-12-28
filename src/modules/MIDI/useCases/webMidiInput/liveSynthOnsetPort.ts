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

type Voice = ReturnType<typeof builtinSynthVoice.read>;
type MonitoredNote = Omit<Parameters<Voice['scheduleAutomatedNote']>[0], 'followedParams'>;
type MonitoredResult = {
    source: ReturnType<Voice['scheduleAutomatedNote']>['source'];
    retire: ReturnType<Voice['scheduleAutomatedNote']>['retireAutomation'];
    setPitchBend: (cents: number, audioTime: number) => void;
};
type PrepareMonitoredSynthVoice = (
    trackId: string,
    deviceId: string
) => ((beat: number, note: MonitoredNote, initialCents?: number) => MonitoredResult | null) | null;

let monitored: PrepareMonitoredSynthVoice | null = null;

export function prepareMonitoredSynthVoice(trackId: string, deviceId: string) {
    if (monitored === null) {
        throw new Error(
            'prepareMonitoredSynthVoice: no port is registered; call registerLiveMidiInputPorts() in src/app/registerLiveMidiInputPorts.ts'
        );
    }
    return monitored(trackId, deviceId);
}

export function setMonitoredSynthVoicePort(port: PrepareMonitoredSynthVoice): void {
    monitored = port;
}
