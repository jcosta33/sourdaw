import { type builtinSynthVoice } from '#/modules/AudioEngine/useCases';
import { type BuiltinSynthAutomation } from '#/utils/builtinSynthAutomation';

/**
 * The built-in synth voices that follow automation and have points left to write.
 *
 * Such a voice is written as far as each scheduler window reaches, release included, so it has to be
 * advanced until it says it is done. A voice the transport stopped is forgotten instead: nothing may
 * write to it again.
 *
 * Module state, for the reason `heldNoteExpressionState` is.
 */

type BuiltinSynthVoicePort = ReturnType<typeof builtinSynthVoice.read>;

export type HeldSynthVoice = {
    /** The built-in synth device that voiced the note. */
    deviceId: string;
    /** That device's settings as last seen unbypassed on the track, which finish the note once it is gone. */
    params: ReturnType<BuiltinSynthVoicePort['getSynthParamsFromDevices']>;
    /** What this voice last read for each parameter, which it keeps where a loop wrap leaves no lane yet. */
    lastRead: Map<string, ReturnType<BuiltinSynthAutomation['readAtBeat']>>;
    laneParams: ReadonlySet<string>;
    lateLanes?: { params: Set<string>; eligibleLaneIds: ReadonlySet<string>; gateEndTime: number };
    advance: ReturnType<BuiltinSynthVoicePort['scheduleAutomatedNote']>['advance'];
};

export const heldSynthVoicesByTrack = new Map<string, HeldSynthVoice[]>();

type MonitoredSynthVoice = {
    trackId: string;
    voice: HeldSynthVoice;
    retireAutomation: ReturnType<BuiltinSynthVoicePort['scheduleAutomatedNote']>['retireAutomation'];
};

export const monitoredSynthVoices = new Set<MonitoredSynthVoice>();

export function registerMonitoredSynthVoice(record: MonitoredSynthVoice): MonitoredSynthVoice['retireAutomation'] {
    const registration = { trackId: record.trackId, voice: record.voice, retireAutomation: record.retireAutomation };
    monitoredSynthVoices.add(registration);
    let retired = false;
    return (audioTime) => {
        if (retired) {
            return false;
        }
        retired = true;
        monitoredSynthVoices.delete(registration);
        return registration.retireAutomation(audioTime);
    };
}
