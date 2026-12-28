import {
    admitRecordingMidiExpression,
    admitRecordingMidiNoteOff,
    admitRecordingMidiNoteOn,
    findOpenRecordingMidiAdmission,
    findOpenRecordingMidiMemberAdmission,
    getRecordingMidiAdmission,
    isRecordingMidiInputExcluded,
    recordingMidiSourceBeatAt,
    retireRecordingMidiAdmission,
    takeOwnsRecordingRoot,
} from '#/modules/Arrangement/useCases';
import { getAudioContext } from '#/modules/AudioEngine/useCases';
import {
    setLiveSynthOnsetPort,
    setMonitoredSynthVoicePort,
    setRecordingMidiAdmissionPort,
} from '#/modules/MIDI/useCases';
import { setGestureClockSource } from '#/modules/Transport/stores';
import {
    prepareLiveSynthOnset,
    prepareMonitoredSynthVoice,
    readNativeEngineCursorBeats,
} from '#/modules/Transport/useCases';

/**
 * Live MIDI input starts before bootstrap settles, so a note can arrive first.
 * Its handler path reads the recording admission port, and the event-time
 * capture reads the gesture clock; both throw while unfilled. They are filled
 * here, by `bootstrapApplication` and by `main.tsx` before it first renders
 * `App`; filling them again replaces the earlier fill with the same values.
 *
 * Gesture timestamping reads the audio clock at the event's own instant and
 * follows the native engine's cursor while that engine is the audible
 * transport; Transport's stores stay leaf modules, so the reads are injected
 * here (see `gestureClockSource.ts`).
 */
export function registerLiveMidiInputPorts(): void {
    setRecordingMidiAdmissionPort({
        admitRecordingMidiNoteOn,
        admitRecordingMidiNoteOff,
        admitRecordingMidiExpression,
        findOpenRecordingMidiAdmission,
        findOpenRecordingMidiMemberAdmission,
        getRecordingMidiAdmission,
        retireRecordingMidiAdmission,
        takeOwnsRecordingRoot,
        recordingMidiSourceBeatAt,
        isRecordingMidiInputExcluded,
    });
    setLiveSynthOnsetPort(prepareLiveSynthOnset);
    setMonitoredSynthVoicePort(prepareMonitoredSynthVoice);
    setGestureClockSource({
        getAudioTimeSeconds: () => getAudioContext().currentTime,
        readNativeCursorBeats: () => readNativeEngineCursorBeats(),
    });
}
