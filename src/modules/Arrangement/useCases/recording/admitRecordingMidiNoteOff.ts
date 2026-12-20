import { findOpenRecordingMidiAdmission } from './findOpenRecordingMidiAdmission';
import { recordingCommitGroups } from './recordingCommitGroup';
import { recordingMidiBound } from './recordingMidiBound';
import { recordingMidiPlacementBeatsFor } from './recordingMidiPlacementBeatsFor';
import { recordingMidiSourceBeatAt } from './recordingMidiSourceBeatAt';
import { takeOwnsRecordingRoot } from './takeOwnsRecordingRoot';

type EventPosition = { beat: number; passIndex: number };

export function admitRecordingMidiNoteOff(input: {
    channel: number;
    note: number;
    audioTime: number;
    position: EventPosition;
}): void {
    if (!takeOwnsRecordingRoot()) {
        return;
    }
    const admitted = findOpenRecordingMidiAdmission(input.channel, input.note);
    if (
        !admitted ||
        !recordingCommitGroups.reconcileAdmission(admitted.clipId) ||
        input.audioTime < admitted.onsetAudioTime
    ) {
        return;
    }
    const bound = recordingMidiBound.read();
    const overdubPlacement =
        admitted.overdubPlacement?.clipId === admitted.clipId ? admitted.overdubPlacement : undefined;
    if (bound.status === 'bounded') {
        const exclusiveEnd = overdubPlacement
            ? overdubPlacement.clipBeat +
              recordingMidiPlacementBeatsFor(overdubPlacement, bound.ending.contextSeconds - admitted.onsetAudioTime)
            : recordingMidiSourceBeatAt(admitted.clipId, bound.ending.midiPosition);
        if (exclusiveEnd !== null) {
            admitted.exclusiveSourceEndBeat = exclusiveEnd;
        }
    }
    const endsAtBound = bound.status === 'bounded' && input.audioTime >= bound.ending.contextSeconds;
    const endedAt = endsAtBound ? bound.ending.contextSeconds : input.audioTime;
    const releaseSourceBeat = overdubPlacement
        ? overdubPlacement.clipBeat +
          recordingMidiPlacementBeatsFor(overdubPlacement, endedAt - admitted.onsetAudioTime)
        : recordingMidiSourceBeatAt(admitted.clipId, endsAtBound ? bound.ending.midiPosition : input.position);
    if (releaseSourceBeat === null) {
        return;
    }
    admitted.releaseAudioTime = endedAt;
    admitted.releaseSourceBeat = releaseSourceBeat;
}
