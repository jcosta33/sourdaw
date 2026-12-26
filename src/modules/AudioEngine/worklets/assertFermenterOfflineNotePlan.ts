import { type FermenterOfflineNote } from '../models/FermenterOfflineNotes';

function hasValidPayload(note: FermenterOfflineNote): boolean {
    if (!Number.isFinite(note.note)) {
        return false;
    }
    if (note.type === 'noteExpression') {
        return (
            Number.isFinite(note.channel) &&
            Number.isFinite(note.bendSemitones) &&
            Number.isFinite(note.pressure) &&
            Number.isFinite(note.slide)
        );
    }
    if (note.channel !== undefined && !Number.isFinite(note.channel)) {
        return false;
    }
    return note.type !== 'noteOn' || Number.isFinite(note.velocity);
}

export function assertFermenterOfflineNotePlan(notes: readonly FermenterOfflineNote[]): void {
    const candidate: unknown = notes;
    if (!Array.isArray(candidate)) {
        throw new TypeError('Invalid Fermenter offline note plan');
    }
    let previousFrame = 0;
    for (const note of notes) {
        if (
            !note ||
            (note.type !== 'noteOn' && note.type !== 'noteOff' && note.type !== 'noteExpression') ||
            !Number.isSafeInteger(note.sampleFrame) ||
            note.sampleFrame < previousFrame ||
            !hasValidPayload(note)
        ) {
            throw new Error('Invalid Fermenter offline note plan');
        }
        previousFrame = note.sampleFrame;
    }
}
