import { type MidiClipNoteSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiPitchBend } from '../../models/MidiNote';
import { midiStore } from '../../stores/midiStore';
import { cloneMidiNoteForAdmission } from '../../transformers/cloneMidiNoteForAdmission';

type AppendRecordedMidiControllersInput = {
    clipId: string;
    notes?: readonly MidiClipNoteSnapshot[];
    cc: readonly MidiCC[];
    pitchBend: readonly MidiPitchBend[];
};

/** The per-clip lists with `appended` after the clip's existing rows; the lists themselves when there is nothing to add. */
function withAppendedRows<TRow>(
    rowsByClipId: Record<string, TRow[]>,
    clipId: string,
    appended: readonly TRow[]
): Record<string, TRow[]> {
    if (appended.length === 0) {
        return rowsByClipId;
    }
    const existing = rowsByClipId[clipId] ?? [];
    return { ...rowsByClipId, [clipId]: [...existing, ...appended] };
}

/**
 * Append a take's notes, controller, and pitch-bend rows to its clip in ONE store
 * write, in the order given. Unlike `addMidiCC`, which keeps a lane's
 * (beat, channel, controller) point unique for editing, a take keeps every
 * message: a burst sharing one beat, such as an RPN select, data entry and
 * null-RPN sequence, must survive whole.
 *
 * Carries no undo entry of its own: the recording commit snapshots the rows it
 * writes, and an overdub pass writes through `appendOverdubControllers`. Rows come
 * with the ids they keep and were validated when they were buffered, so this
 * trusts them.
 */
export function appendRecordedMidiControllers({
    clipId,
    notes,
    cc,
    pitchBend,
}: AppendRecordedMidiControllersInput): void {
    const clonedNotes = notes ? notes.map((note) => cloneMidiNoteForAdmission({ ...note })) : [];
    if (clonedNotes.length === 0 && cc.length === 0 && pitchBend.length === 0) {
        return;
    }
    const midiState = midiStore.value;
    if (!midiState) {
        return;
    }

    midiStore.set({
        ...midiState,
        notesByClipId: withAppendedRows(midiState.notesByClipId, clipId, clonedNotes),
        ccByClipId: withAppendedRows(midiState.ccByClipId, clipId, cc),
        pitchBendByClipId: withAppendedRows(midiState.pitchBendByClipId, clipId, pitchBend),
    });
}
