import { scheduleBuiltinSynthNote } from '../engine/scheduleBuiltinSynthNote';
import {
    type BuiltinSynthAdvance,
    type BuiltinSynthMpeParams,
    type BuiltinSynthParams,
    type BuiltinSynthVoiceAutomation,
} from '../models/BuiltinSynthTypes';
import { type OfflineSumConnector } from '../models/OfflineSumConnector';

type ScheduleAutomatedNoteInput = BuiltinSynthVoiceAutomation & {
    ctx: BaseAudioContext;
    destination: AudioNode;
    pitch: number;
    startTime: number;
    duration: number;
    velocity: number;
    params: BuiltinSynthParams;
    mpe?: BuiltinSynthMpeParams;
    clipGain?: number;
    connectSum?: OfflineSumConnector;
};

type AutomatedNote = {
    source: OscillatorNode & { _env: GainNode };
    advance: BuiltinSynthAdvance;
    retireAutomation: (audioTime: number) => boolean;
};
type MonitoredNote = AutomatedNote & { setPitchBend: (cents: number, audioTime: number) => void };

/** One built-in synth note whose followed parameters `advance` writes as the automation is read. */
export function scheduleAutomatedNote(
    input: ScheduleAutomatedNoteInput & { monitoredPitchBend: { initialCents: number } }
): MonitoredNote;
export function scheduleAutomatedNote(input: ScheduleAutomatedNoteInput): AutomatedNote;
export function scheduleAutomatedNote({
    followedParams,
    clipGain = 1,
    ...note
}: ScheduleAutomatedNoteInput & {
    monitoredPitchBend?: { initialCents: number };
}): AutomatedNote {
    if (note.monitoredPitchBend) {
        return scheduleBuiltinSynthNote({
            ...note,
            monitoredPitchBend: note.monitoredPitchBend,
            clipGain,
            automation: { followedParams },
        });
    }
    return scheduleBuiltinSynthNote({ ...note, clipGain, automation: { followedParams } });
}
