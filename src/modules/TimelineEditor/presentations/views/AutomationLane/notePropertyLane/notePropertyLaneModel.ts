import { pushUndoEntry } from '#/modules/Command/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { type projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';

import { getPaintedNoteLeft, getPaintedNoteWidth } from '../../../helpers/pianoRollConstants';

export type MidiNote = NonNullable<typeof midiStore.value>['notesByClipId'][string][number];
export type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;

export type NoteCurvePoint = { offsetBeats: number; value: number };
export type LaneNoteEntry = { note: MidiNote; clipId: string };
/** `oldVal` is the number the lane showed; `wasStored` says whether the note held it. */
export type UndoChange = { clipId: string; id: string; oldVal: number; wasStored: boolean; newVal: number };
export type GestureStartValues = Map<string, { clipId: string; storedId: string; value: number; stored: boolean }>;

/**
 * How a lane writes its property. Every note stores velocity and the like. An optional property comes
 * with `hasValue`: a note without it differs from one storing the number the lane shows for it, so undo
 * has to remove it again.
 */
export type NotePropertyWriter =
    | {
          hasValue?: never;
          setValue: (clipId: string, noteId: string, value: number) => void;
          /** Set the values on multiple notes at once (called during ramp drag). */
          setValues?: (clipId: string, updates: { noteId: string; velocity: number }[]) => void;
      }
    | {
          hasValue: (note: MidiNote) => boolean;
          setValue: (clipId: string, noteId: string, value: number | undefined) => void;
          setValues?: never;
      };

export type NotePropertyReader = {
    getValue: (note: MidiNote) => number;
    hasValue?: (note: MidiNote) => boolean;
};

const isStored = (reader: NotePropertyReader, note: MidiNote): boolean =>
    reader.hasValue === undefined ? true : reader.hasValue(note);

export type NotePropertyMidiState = {
    notesByClipId: Record<string, MidiNote[]>;
    ccByClipId: Record<string, unknown[]>;
    pitchBendByClipId: Record<string, unknown[]>;
};

export type NotePropertyTrackState = {
    tracks: Array<{
        id: string;
        color?: string;
        clips: Array<{
            id: string;
            color?: string;
            startBeat?: number;
            endBeat?: number;
            midiOffsetBeats?: number;
            loopEnabled?: boolean;
            loopLength?: number;
            loopOriginBeat?: number;
        }>;
    }>;
    selectedTrackId: string | null;
};

export const DEFAULT_NOTE_PROPERTY_MIDI_STATE: NotePropertyMidiState = {
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

export const DEFAULT_NOTE_PROPERTY_TRACK_STATE: NotePropertyTrackState = {
    tracks: [],
    selectedTrackId: null,
};

export const selectLaneSelection = (
    laneNotes: readonly LaneNoteEntry[],
    selectedNoteIds: ReadonlySet<string>
): { selectedEntries: LaneNoteEntry[]; sortedSelected: LaneNoteEntry[] } => {
    const selectedEntries = laneNotes.filter((entry) => selectedNoteIds.has(entry.note.id));
    const sortedSelected = [...selectedEntries].sort((alpha, beta) => alpha.note.startBeat - beta.note.startBeat);
    return { selectedEntries, sortedSelected };
};

/** A lane this tall has room for the numbers above its bars. */
export const LANE_NUMBERS_MIN_HEIGHT = 60;

/** The free strip above the value scale. */
export const lanePadForHeight = (height: number): number => (height >= LANE_NUMBERS_MIN_HEIGHT ? 17 : 6);

/** The free strip under the scale of a point lane, so that the dot of the lowest value is whole. */
export const POINT_LANE_BOTTOM_PAD = 4;

/** A lane too low for both strips has no scale left, never a negative one. */
const laneScaleHeight = (height: number, bottomPad: number): number =>
    Math.max(0, height - bottomPad - lanePadForHeight(height));

/**
 * Lane-local y of a value from 0 to 127: the one scale that painting, hit testing and dragging share.
 * With a `bottomPad` of 0 the scale ends on the lane's edge.
 */
export const laneYForValue = (value: number, height: number, bottomPad = 0): number =>
    lanePadForHeight(height) + (1 - value / 127) * laneScaleHeight(height, bottomPad);

/** The inverse of `laneYForValue`, unrounded and clamped to 0–127. */
export const laneScaleAtY = (y: number, height: number, bottomPad = 0): number => {
    const scaleHeight = laneScaleHeight(height, bottomPad);
    if (scaleHeight === 0) {
        return 0;
    }
    const fromTop = (y - lanePadForHeight(height)) / scaleHeight;
    return (1 - Math.max(0, Math.min(1, fromTop))) * 127;
};

/**
 * A handle's centre, kept at least half the handle inside a lane. A centre outside the lane stays
 * where it is, so what lies before or past the lane is not brought into reach. An extent of 0 is
 * unmeasured.
 */
export const holdHandleInside = (centre: number, half: number, extent: number): number => {
    const end = extent > 0 ? extent : Number.POSITIVE_INFINITY;
    if (centre < 0 || centre > end) {
        return centre;
    }
    return Math.min(Math.max(centre, half), end - half);
};

/** A point's beat after the pointer has travelled `dx` pixels from its press. */
export const beatDraggedBy = (beat: number, dx: number, beatWidth: number, floor = 0): number =>
    Math.max(floor, beat + dx / beatWidth);

/** Half the 12px press area of a ramp handle. */
export const RAMP_HANDLE_HALF = 6;

/** Whether a ramp handle would overhang the lane's bottom edge and is held above its value. */
export const isRampHandleHeld = (value: number, laneHeight: number): boolean => {
    const scaleHeight = laneHeight - lanePadForHeight(laneHeight);
    return scaleHeight > 0 && (value / 127) * scaleHeight < RAMP_HANDLE_HALF;
};

/** Lane-local y → a whole 0–127 property value. */
export const valueFromLaneY = (y: number, height: number, bottomPad = 0): number =>
    Math.round(laneScaleAtY(y, height, bottomPad));

/**
 * Opened clips the selection reaches into. Only those join the lane's scope
 * (the primary clip is always in), so a selection confined to the primary clip
 * leaves the lane exactly as narrow as it was before multi-clip editing.
 */
export const selectionTouchedClipIds = (
    openedClipNotes: Record<string, MidiNote[]> | undefined,
    selectedNoteIds: ReadonlySet<string>
): Set<string> => {
    const touched = new Set<string>();
    for (const [clipId, clipNotes] of Object.entries(openedClipNotes ?? {})) {
        if (clipNotes.some((node) => selectedNoteIds.has(node.id))) {
            touched.add(clipId);
        }
    }
    return touched;
};

export type BuildLaneNotesInput = {
    clipId: string | null;
    notesByClipId: Record<string, MidiNote[]>;
    primaryClipNotes: MidiNote[] | undefined;
    openedClipNotes: Record<string, MidiNote[]> | undefined;
    selectedNoteIds: ReadonlySet<string>;
};

/**
 * The lane's whole note feed: the primary clip's notes plus the selected
 * clips' notes, each carrying its owner. Every consumer below — the paint
 * loop, the hit test, the ramp anchors, the undo diffs — walks this one feed,
 * so none of them can drift back into a single-clip scope.
 */
export const buildLaneNotes = ({
    clipId,
    notesByClipId,
    primaryClipNotes,
    openedClipNotes,
    selectedNoteIds,
}: BuildLaneNotesInput): LaneNoteEntry[] => {
    const entries: LaneNoteEntry[] = [];
    if (clipId) {
        for (const note of primaryClipNotes ?? notesByClipId[clipId] ?? []) {
            entries.push({ note, clipId });
        }
    }
    for (const ownerClipId of selectionTouchedClipIds(openedClipNotes, selectedNoteIds)) {
        for (const note of openedClipNotes?.[ownerClipId] ?? []) {
            entries.push({ note, clipId: ownerClipId });
        }
    }
    return entries;
};

/** The value of every stored note in a gesture's scope when it starts, keyed by view note id. */
export const captureInitialValues = (
    entries: readonly LaneNoteEntry[],
    reader: NotePropertyReader,
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined
): GestureStartValues =>
    new Map(
        entries.map((entry) => {
            const storedNote = baseGapOwnerOf(takeProjections, entry.note.id)?.row ?? entry.note;
            return [
                entry.note.id,
                {
                    clipId: entry.clipId,
                    storedId: storedNote.id,
                    value: reader.getValue(storedNote),
                    stored: isStored(reader, storedNote),
                },
            ];
        })
    );

/**
 * Diff the live store against a gesture's captured start, reading each note
 * from its own clip. Undo keeps the keyboard velocity path's shape: one entry
 * per gesture, every note addressed through its owner clip.
 */
export const collectUndoChanges = (initialValues: GestureStartValues, reader: NotePropertyReader): UndoChange[] => {
    const changes: UndoChange[] = [];
    const seen = new Set<string>();
    for (const initial of initialValues.values()) {
        const key = JSON.stringify([initial.clipId, initial.storedId]);
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        const finalNote = (midiStore.value?.notesByClipId[initial.clipId] ?? []).find(
            (node) => node.id === initial.storedId
        );
        if (finalNote) {
            const newVal = reader.getValue(finalNote);
            const becameStored = !initial.stored && isStored(reader, finalNote);
            if (newVal !== initial.value || becameStored) {
                changes.push({
                    clipId: initial.clipId,
                    id: initial.storedId,
                    oldVal: initial.value,
                    wasStored: initial.stored,
                    newVal,
                });
            }
        }
    }
    return changes;
};

const replayChange = (writer: NotePropertyWriter, change: UndoChange, side: 'oldVal' | 'newVal'): void => {
    if (side === 'oldVal' && writer.hasValue !== undefined && !change.wasStored) {
        writer.setValue(change.clipId, change.id, undefined);
        return;
    }
    writer.setValue(change.clipId, change.id, change[side]);
};

/**
 * Restore one side of a gesture's diff. With a `setValues` the diff is
 * batched per clip — one store update per clip keeps each clip's edit atomic.
 */
export const replayChanges = (
    changes: UndoChange[],
    side: 'oldVal' | 'newVal',
    writer: NotePropertyWriter,
    setValues?: (clipId: string, updates: { noteId: string; velocity: number }[]) => void
): void => {
    if (!setValues) {
        for (const change of changes) {
            replayChange(writer, change, side);
        }
        return;
    }
    const updatesByClip = new Map<string, { noteId: string; velocity: number }[]>();
    for (const change of changes) {
        const updates = updatesByClip.get(change.clipId) ?? [];
        updates.push({ noteId: change.id, velocity: change[side] });
        updatesByClip.set(change.clipId, updates);
    }
    for (const [ownerClipId, updates] of updatesByClip) {
        setValues(ownerClipId, updates);
    }
};

export type PushGestureUndoInput = {
    changes: UndoChange[];
    label: string;
    writer: NotePropertyWriter;
    setValues?: (clipId: string, updates: { noteId: string; velocity: number }[]) => void;
};

export const pushGestureUndo = ({ changes, label, writer, setValues }: PushGestureUndoInput): void => {
    if (changes.length === 0) {
        return;
    }
    pushUndoEntry(
        label,
        () => {
            replayChanges(changes, 'oldVal', writer, setValues);
        },
        () => {
            replayChanges(changes, 'newVal', writer, setValues);
        }
    );
};

export const frozenOwnerOf = (takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined, viewId: string) => {
    for (const projection of takeProjections?.values() ?? []) {
        const owner = projection.ownersByViewId.get(viewId);
        if (owner) {
            return owner;
        }
    }
    return undefined;
};

export const baseGapOwnerOf = (
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined,
    viewId: string
) => {
    for (const projection of takeProjections?.values() ?? []) {
        const owner = projection.baseOwnersByViewId.get(viewId);
        if (owner) {
            return owner;
        }
    }
    return undefined;
};

export const storedIdFor = (
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined,
    viewId: string
): string => baseGapOwnerOf(takeProjections, viewId)?.row.id ?? viewId;

export const colorForClipInTracks = (trackState: NotePropertyTrackState, ownerClipId: string): string => {
    for (const track of trackState.tracks) {
        const clip = track.clips.find((context) => context.id === ownerClipId);
        if (clip) {
            return clip.color || track.color || 'oklch(0.45 0.06 250)';
        }
    }
    return 'oklch(0.45 0.06 250)';
};

export type ValueRampInput = {
    entries: readonly LaneNoteEntry[];
    firstNote: MidiNote;
    startValue: number;
    endValue: number;
    writeValue: (ownerClipId: string, viewId: string, value: number) => void;
};

export const writeValueRamp = ({ entries, firstNote, startValue, endValue, writeValue }: ValueRampInput): void => {
    const lastEntry = entries[entries.length - 1];
    const beatSpan = lastEntry === undefined ? 0 : lastEntry.note.startBeat - firstNote.startBeat;
    for (const { note: node, clipId: ownerClipId } of entries) {
        let interpolated = startValue;
        if (beatSpan > 0) {
            const time = (node.startBeat - firstNote.startBeat) / beatSpan;
            interpolated = startValue + (endValue - startValue) * time;
        }
        writeValue(ownerClipId, node.id, Math.round(interpolated));
    }
};

export type RampHandleGeometry = {
    leftX: number;
    rightX: number;
    leftVal: number;
    rightVal: number;
};

export const buildRampHandleGeometry = (
    sortedSelected: readonly LaneNoteEntry[],
    getValue: (note: MidiNote) => number,
    beatWidth: number,
    originBeat = 0
): RampHandleGeometry | null => {
    if (sortedSelected.length < 2) {
        return null;
    }
    const firstSelected = sortedSelected[0];
    const lastSelected = sortedSelected[sortedSelected.length - 1];
    if (firstSelected === undefined || lastSelected === undefined) {
        return null;
    }
    const barCentre = (note: MidiNote): number =>
        getPaintedNoteLeft(note.startBeat, beatWidth, originBeat) + getPaintedNoteWidth(note.duration * beatWidth) / 2;
    return {
        leftX: barCentre(firstSelected.note),
        rightX: barCentre(lastSelected.note),
        leftVal: getValue(firstSelected.note),
        rightVal: getValue(lastSelected.note),
    };
};

export const rampAnchors = (
    entries: readonly LaneNoteEntry[]
): { first: LaneNoteEntry; last: LaneNoteEntry } | null => {
    const first = entries[0];
    const last = entries[entries.length - 1];
    if (first === undefined || last === undefined) {
        return null;
    }
    return { first, last };
};
