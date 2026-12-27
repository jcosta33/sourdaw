import { type ActiveNoteData } from '../../models/WebMidiTypes';

/** Whether a held note captured any per-note MPE expression before release or Stop. */
export function hasRecordedNoteExpression(noteData: ActiveNoteData): boolean {
    return (
        noteData.pressure !== undefined ||
        noteData.slide !== undefined ||
        noteData.pitchBend !== undefined ||
        noteData.expressionTrails !== undefined
    );
}
