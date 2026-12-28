import { type ToasterOfflineNote } from '../models/ToasterOfflineNotes';

function isOfflineNoteType(type: unknown): boolean {
    return type === 'noteOn' || type === 'noteOff';
}

export function assertToasterOfflineNoteOrder(notes: readonly ToasterOfflineNote[]): void {
    let previousFrame = 0;
    for (const note of notes) {
        if (
            !isOfflineNoteType(note.type) ||
            !Number.isSafeInteger(note.sampleFrame) ||
            note.sampleFrame < previousFrame
        ) {
            throw new Error('Invalid Toaster offline note plan');
        }
        previousFrame = note.sampleFrame;
    }
}
