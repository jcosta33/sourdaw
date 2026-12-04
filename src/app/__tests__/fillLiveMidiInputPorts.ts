import { setRecordingMidiAdmissionPort } from '#/modules/MIDI/useCases';

import { fillTransportRegisteredPorts } from './fillTransportRegisteredPorts';

/** Fills what `registerLiveMidiInputPorts` fills, with a recording admission that admits nothing and excludes no input. */
export const fillLiveMidiInputPorts = (): void => {
    setRecordingMidiAdmissionPort({
        isRecordingMidiInputExcluded: () => false,
        admitRecordingMidiNoteOn: () => null,
        admitRecordingMidiNoteOff: () => undefined,
        admitRecordingMidiExpression: () => undefined,
        findOpenRecordingMidiAdmission: () => undefined,
        findOpenRecordingMidiMemberAdmission: () => undefined,
        getRecordingMidiAdmission: () => undefined,
        retireRecordingMidiAdmission: () => undefined,
        takeOwnsRecordingRoot: () => false,
        recordingMidiSourceBeatAt: () => null,
    });
    fillTransportRegisteredPorts();
};
