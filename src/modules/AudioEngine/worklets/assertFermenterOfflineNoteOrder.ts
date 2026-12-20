import { type FermenterOfflineNote } from '../models/FermenterOfflineNotes';

export function assertFermenterOfflineNoteOrder(notes: readonly FermenterOfflineNote[]): void {
    if (!Array.isArray(notes)) {
        throw new Error('Invalid Fermenter offline note plan');
    }
    let previousFrame = 0;
    for (const note of notes) {
        if (
            !note ||
            (note.type !== 'noteOn' && note.type !== 'noteOff' && note.type !== 'noteExpression') ||
            !Number.isSafeInteger(note.sampleFrame) ||
            note.sampleFrame < previousFrame
        ) {
            throw new Error('Invalid Fermenter offline note plan');
        }
        previousFrame = note.sampleFrame;
    }
}
