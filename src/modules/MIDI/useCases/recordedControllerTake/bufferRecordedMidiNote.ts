import { type MidiNote } from '../../models/MidiNote';
import { cloneMidiNoteForAdmission } from '../../transformers/cloneMidiNoteForAdmission';

import { openRecordedControllerBuffer } from './openRecordedControllerBuffer';

type BufferRecordedMidiNoteInput = {
    clipId: string;
    note: MidiNote;
};

/** Buffer one overdubbed note of the take, in release order, to land with the pass's undoable action. */
export function bufferRecordedMidiNote({ clipId, note }: BufferRecordedMidiNoteInput): void {
    const buffer = openRecordedControllerBuffer(clipId);
    if (!buffer) {
        return;
    }
    buffer.notes.push(cloneMidiNoteForAdmission({ ...note }));
}
