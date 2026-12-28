import { type RecordingMidiAdmission } from '../../stores/activeRecordingRef';

import { recordingMidiPlacementBeatsFor } from './recordingMidiPlacementBeatsFor';
import { recordingMidiSourceBeatAt } from './recordingMidiSourceBeatAt';

type EventPosition = { beat: number; passIndex: number };

/**
 * The source beat of an admitted MIDI event at a later audio time: the
 * overdub placement's own coordinate when it has one, otherwise the captured
 * pass position.
 */
export function recordingMidiAdmissionSourceBeatAt(
    admission: Pick<RecordingMidiAdmission, 'clipId' | 'onsetAudioTime' | 'overdubPlacement'>,
    audioTime: number,
    position: EventPosition
): number | null {
    const placement = admission.overdubPlacement;
    if (placement?.clipId === admission.clipId) {
        return placement.clipBeat + recordingMidiPlacementBeatsFor(placement, audioTime - admission.onsetAudioTime);
    }
    return recordingMidiSourceBeatAt(admission.clipId, position);
}
