import { type MidiNote } from '../../models/MidiNote';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';

export function areMidiNoteSnapshotsEqual(left: readonly MidiNote[], right: readonly MidiNote[]): boolean {
    return midiNotesEqual(left, right);
}
