import { type builtinSynthVoice } from '#/modules/AudioEngine/useCases';

import { type ActiveNoteData } from '../../models/WebMidiTypes';

import { captureBrowserEventPositionAt } from './captureBrowserEventPositionAt';
import { type prepareMonitoredSynthVoice } from './prepareMonitoredSynthVoice';

export const HOLD_UNTIL_NOTE_OFF_SECONDS = 60;

type Voice = ReturnType<typeof builtinSynthVoice.read>;
type StartMonitored = NonNullable<ReturnType<typeof prepareMonitoredSynthVoice>>;
type Input = {
    startMonitored: StartMonitored;
    context: BaseAudioContext;
    destination: AudioNode;
    dispatchFrame: number;
    compensationDelay: number;
    velocity: number;
    params: ReturnType<Voice['getSynthParamsFromDevices']>;
    openingDetuneCents: number | undefined;
    noteData: ActiveNoteData;
};

export function startMonitoredWebMidiSynthNote(input: Input): boolean {
    const {
        startMonitored,
        context,
        destination,
        dispatchFrame,
        compensationDelay,
        velocity,
        params,
        openingDetuneCents,
        noteData,
    } = input;
    const audioTime = (dispatchFrame + 0.5) / context.sampleRate - compensationDelay;
    const position = captureBrowserEventPositionAt(audioTime);
    if (!position) {
        return false;
    }
    const monitored = startMonitored(
        position.beat,
        {
            ctx: context,
            destination,
            pitch: noteData.note,
            startTime: dispatchFrame / context.sampleRate,
            duration: HOLD_UNTIL_NOTE_OFF_SECONDS,
            velocity,
            params,
        },
        openingDetuneCents
    );
    if (!monitored) {
        return false;
    }
    noteData.osc = monitored.source;
    noteData.monitoredSynthVoice = { retire: monitored.retire, setPitchBend: monitored.setPitchBend };
    return true;
}
