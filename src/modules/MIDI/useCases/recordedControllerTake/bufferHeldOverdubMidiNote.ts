import { type MidiNote } from '../../models/MidiNote';
import { cloneMidiNoteForAdmission } from '../../transformers/cloneMidiNoteForAdmission';

import { openRecordedControllerBuffer } from './openRecordedControllerBuffer';

type BufferHeldOverdubMidiNoteInput = { clipId: string; note: MidiNote };

/** Buffer one held note sealed at Stop for the clip's overdub pass landing. */
export function bufferHeldOverdubMidiNote({ clipId, note }: BufferHeldOverdubMidiNoteInput): void {
    const buffer = openRecordedControllerBuffer(clipId);
    if (!buffer) {
        return;
    }
    buffer.notes.push(cloneMidiNoteForAdmission(note));
}
