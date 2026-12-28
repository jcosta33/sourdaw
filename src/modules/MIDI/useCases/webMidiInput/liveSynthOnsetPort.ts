import type { builtinSynthVoice } from '#/modules/AudioEngine/useCases';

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
