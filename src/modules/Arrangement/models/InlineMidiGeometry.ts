import { countClipLoopPasses } from '#/utils/clipLoopProjection';

import { type ClipRenderModel, type MiniNoteRenderModel } from './TimelineRenderModel';

/** The clip fields that place its content in time. */
export type InlineMidiTimingClip = Pick<
    ClipRenderModel,
    'startBeat' | 'endBeat' | 'loopEnabled' | 'loopLength' | 'midiOffsetBeats'
>;

/** The clip fields the inline MIDI geometry law reads. */
export type InlineMidiGeometryClip = InlineMidiTimingClip & { midiNotes: Omit<MiniNoteRenderModel, 'velocity'>[] };

/** Where a clip's note area sits, in whatever pixel space the caller works in (canvas or content). */
export type InlineMidiFrame = {
    x: number;
    width: number;
    contentTop: number;
    contentHeight: number;
};

/** Pitches the note area shows. The area has `pitchRange + 1` equal rows, the top row being `maxPitch`. */
export type MidiPitchWindow = {
    minPitch: number;
    maxPitch: number;
    pitchRange: number;
    rowHeight: number;
};

/** One drawn note, after loop repeats and clipping to the clip rectangle. */
export type MidiNoteRect = {
    noteId: string;
    pitch: number;
    x: number;
    y: number;
    width: number;
    height: number;
};

/** The position under a pointer: its arrangement beat, the source beat (the unit notes are stored in) and a pitch. */
export type InlineMidiPointer = {
    pointerBeat: number;
    noteBeat: number;
    pitch: number | null;
};

/**
 * The one law that places MIDI notes inside a clip's note area. The renderer
 * draws from it, the hit test finds notes through it and the draw tool turns a
 * pointer into a note through its inverse, so the three cannot disagree.
 *
 * Note `startBeat` is clip-relative source time. A note is drawn at
 * `startBeat - midiOffsetBeats` from the clip start, repeated every loop length
 * while the clip loops.
 */

/** A note area shorter than this is not drawn, so nothing in it can be hit. */
export const MIN_MIDI_CONTENT_HEIGHT = 4;

/** How far a clip's body stands inside its track row. */
export const CLIP_TOP_INSET_CSS_PX = 1;
/** 2 px of room plus the row's own 1 px line. */
const CLIP_BOTTOM_INSET_CSS_PX = 3;

/** The inline editor's note area, above and below, from the row. The hit test reads pitches from it. */
const INLINE_ROW_INSET = 2;
/** The clip's name takes this much of a closed clip, from the clip's top. */
const PREVIEW_HEADER_HEIGHT = 18;
/** Where the name's line box ends in the row: under the clip's top, 3 px of padding and a 13 px line. */
const NAME_LINE_BOTTOM = CLIP_TOP_INSET_CSS_PX + 3 + 13;
/** Room between a closed clip's lowest notes and its bottom edge. */
const PREVIEW_BOTTOM_GAP = 3;

/** How far a clip's body ends above its row's foot. An edited clip keeps to its note area's inset. */
export const clipBottomInsetCssPx = (inline: boolean | undefined): number =>
    inline ? INLINE_ROW_INSET : CLIP_BOTTOM_INSET_CSS_PX;

/**
 * Where a MIDI clip's note area sits inside its track row: inset from the row
 * while inline editing, under the clip's name and clear of its bottom edge
 * otherwise. A row too short for both gives up that clearance first, then the room
 * under the name down to where its line ends. Every renderer and the hit test place
 * the area from here, and a closed audio clip places its waveform from it.
 * `pixelScale` converts the CSS-pixel insets for a renderer working in device pixels.
 */
export const resolveMidiClipFrame = (
    inline: boolean,
    x: number,
    width: number,
    trackY: number,
    trackHeight: number,
    pixelScale = 1
): InlineMidiFrame => {
    const bottom = clipBottomInsetCssPx(inline) * pixelScale;
    const underName = (CLIP_TOP_INSET_CSS_PX + PREVIEW_HEADER_HEIGHT) * pixelScale;
    const highestForNotes = trackHeight - bottom - MIN_MIDI_CONTENT_HEIGHT * pixelScale;
    const previewTop = Math.max(NAME_LINE_BOTTOM * pixelScale, Math.min(underName, highestForNotes));
    const top = inline ? INLINE_ROW_INSET * pixelScale : previewTop;
    const room = trackHeight - top - bottom;
    const spare = Math.max(0, room - MIN_MIDI_CONTENT_HEIGHT * pixelScale);
    const gap = inline ? 0 : Math.min(PREVIEW_BOTTOM_GAP * pixelScale, spare);
    return { x, width, contentTop: trackY + top, contentHeight: room - gap };
};

/** Insets scaled to device px do not add back to whole numbers: 4 px of room can read 3.999999999999999. */
const FLOAT_ERROR_PX = 1e-6;

/** Whether a note area `height` high, in device px, is at least `leastCssPx` high. */
export const isNoteAreaAtLeast = (height: number, leastCssPx: number, pixelScale = 1): boolean =>
    height >= leastCssPx * pixelScale - FLOAT_ERROR_PX;

/** False when the note area is too short to draw, so nothing in it can be hit. */
export const isMidiFrameDrawable = (frame: InlineMidiFrame, pixelScale = 1): boolean =>
    isNoteAreaAtLeast(frame.contentHeight, MIN_MIDI_CONTENT_HEIGHT, pixelScale);

/** Backstop for a degenerate loop length; a real loop never has this many passes in view. */
const MAX_VISIBLE_LOOP_PASSES = 4096;
const MIDDLE_C = 60;
const OCTAVE = 12;
const MAX_MIDI_PITCH = 127;
const INLINE_NOTE_MIN_WIDTH = 2;
const PREVIEW_NOTE_MIN_WIDTH = 1.5;
const LOOP_FOLD_EPSILON = 1e-9;

/**
 * Inverse of the drawing law along time: the source note beat drawn at an
 * arrangement beat. A beat before the clip start reads as the start. The beat is
 * folded back through the loop length, then shifted by `midiOffsetBeats`, so a
 * note stored at the result is drawn at `arrangementBeat`.
 */
export const resolveInlineNoteBeat = (clip: InlineMidiTimingClip, arrangementBeat: number): number => {
    const clipDuration = clip.endBeat - clip.startBeat;
    const clipBeat = Math.min(Math.max(arrangementBeat - clip.startBeat, 0), clipDuration);
    const loopLen = clip.loopEnabled && clip.loopLength ? clip.loopLength : clipDuration;
    const offset = clip.midiOffsetBeats ?? 0;
    if (!clip.loopEnabled || loopLen <= 0) {
        return clipBeat + offset;
    }
    const folded = clipBeat % loopLen;
    // A beat on a loop boundary that division error leaves just short of it belongs to the next pass.
    return (loopLen - folded < LOOP_FOLD_EPSILON ? 0 : folded) + offset;
};

/**
 * Pitches shown for `notes`. Inline editing shows whole octaves from C, from the
 * one holding the lowest note to the one holding the highest, so drawing in a
 * visible row never moves the rows; an empty clip shows the octave from middle C.
 * Deleting the last note of an outer octave contracts the window.
 */
export const resolveMidiPitchWindow = (
    notes: InlineMidiGeometryClip['midiNotes'],
    inline: boolean,
    contentHeight: number
): MidiPitchWindow => {
    let minPitch = notes.length === 0 ? MIDDLE_C : MAX_MIDI_PITCH;
    let maxPitch = notes.length === 0 ? MIDDLE_C : 0;
    // A spread (Math.min(...notes.map())) can blow the call stack for clips with
    // very many notes, so the extent is folded in one loop.
    for (const node of notes) {
        if (node.pitch < minPitch) {
            minPitch = node.pitch;
        }
        if (node.pitch > maxPitch) {
            maxPitch = node.pitch;
        }
    }
    if (inline) {
        minPitch = Math.floor(minPitch / OCTAVE) * OCTAVE;
        maxPitch = Math.min((Math.floor(maxPitch / OCTAVE) + 1) * OCTAVE - 1, MAX_MIDI_PITCH);
    }
    const pitchRange = Math.max(maxPitch - minPitch, 1);
    return { minPitch, maxPitch, pitchRange, rowHeight: contentHeight / (pitchRange + 1) };
};

export type MidiNoteRectStyle = {
    inline: boolean;
    /** Device pixels per CSS pixel, for renderers that draw in device pixels. Scales the pixel-sized constants. */
    pixelScale?: number;
    /** Arrangement beats worth drawing; loop passes wholly outside are skipped. Absent means the whole clip. */
    visibleBeats?: { from: number; to: number };
};

type LoopPasses = { first: number; last: number };

/**
 * The loop passes whose bars can touch the visible beats, edges included: a bar
 * in pass k spans [k * loopLen + earliest, k * loopLen + barEnd], and pass k
 * stays when that span meets [from, to]. `minBarBeats` is the beat length of the
 * minimum bar width, since a short note is drawn wider than its duration.
 * Bounded by the clip's own extent and the view, never a fixed pass count, so a
 * long clip on a short loop is drawn and hit in every repeat.
 */
const resolveLoopPasses = (
    clip: InlineMidiGeometryClip,
    clipDuration: number,
    loopLen: number,
    minBarBeats: number,
    visibleBeats: MidiNoteRectStyle['visibleBeats']
): LoopPasses => {
    if (!clip.loopEnabled || loopLen <= 0) {
        return { first: 0, last: 0 };
    }
    if (clip.midiNotes.length === 0) {
        return { first: 0, last: -1 };
    }
    const midiOffset = clip.midiOffsetBeats ?? 0;
    let earliest = Infinity;
    let barEnd = -Infinity;
    for (const note of clip.midiNotes) {
        earliest = Math.min(earliest, note.startBeat - midiOffset);
        barEnd = Math.max(barEnd, note.startBeat - midiOffset + Math.max(note.duration, minBarBeats));
    }
    const lastInClip = countClipLoopPasses(clipDuration, loopLen) - 1;
    if (!visibleBeats) {
        return { first: 0, last: Math.min(lastInClip, MAX_VISIBLE_LOOP_PASSES - 1) };
    }
    const from = visibleBeats.from - clip.startBeat;
    const to = visibleBeats.to - clip.startBeat;
    const first = Math.max(0, Math.ceil((from - barEnd) / loopLen));
    const last = Math.min(lastInClip, Math.floor((to - earliest) / loopLen));
    return { first, last: Math.min(last, first + MAX_VISIBLE_LOOP_PASSES - 1) };
};

/** What places a note of one clip: its note area, its pitch window and the pixel-sized constants. */
export type MidiNoteLayout = {
    clipDuration: number;
    frame: InlineMidiFrame;
    window: MidiPitchWindow;
    minWidth: number;
    heightInset: number;
};

export const resolveMidiNoteLayout = (
    clipDuration: number,
    frame: InlineMidiFrame,
    window: MidiPitchWindow,
    { inline, pixelScale = 1 }: Pick<MidiNoteRectStyle, 'inline' | 'pixelScale'>
): MidiNoteLayout => ({
    clipDuration,
    frame,
    window,
    minWidth: (inline ? INLINE_NOTE_MIN_WIDTH : PREVIEW_NOTE_MIN_WIDTH) * pixelScale,
    heightInset: (inline ? 1 : 0) * pixelScale,
});

/** The top of a pitch's row, and how tall the row's notes are. */
export const resolveMidiRowTop = ({ frame, window }: MidiNoteLayout, pitch: number): number => {
    const pitchNorm = (pitch - window.minPitch) / (window.pitchRange + 1);
    return frame.contentTop + frame.contentHeight - (pitchNorm + 1 / (window.pitchRange + 1)) * frame.contentHeight;
};

export const resolveMidiRowHeight = ({ frame, window, heightInset }: MidiNoteLayout): number =>
    Math.max(1, frame.contentHeight / (window.pitchRange + 1)) - heightInset;

type GeometryNote = InlineMidiGeometryClip['midiNotes'][number];

type NoteBox = { x: number; y: number; width: number; height: number };

/** The same box comes to every visit, rewritten, so a visitor keeps its values and not the object. */
type MidiNoteVisitor<Note extends GeometryNote> = (note: Note, box: Readonly<NoteBox>) => void;

const noteBox: NoteBox = { x: 0, y: 0, width: 0, height: 0 };

/** Visits the rectangle of a note starting `relStart` beats into the clip, clipped to the clip, if any shows. */
const visitMidiNoteRect = <Note extends GeometryNote>(
    layout: MidiNoteLayout,
    note: Note,
    relStart: number,
    visit: MidiNoteVisitor<Note>
): void => {
    const { clipDuration, frame, minWidth } = layout;
    if (relStart >= clipDuration || relStart + note.duration <= 0) {
        return;
    }
    const nx = frame.x + (relStart / clipDuration) * frame.width;
    if (nx >= frame.x + frame.width) {
        return;
    }
    const nw = Math.max(minWidth, (note.duration / clipDuration) * frame.width);
    const finalX = Math.max(nx, frame.x);
    const finalW = Math.min(nw - (finalX - nx), frame.x + frame.width - finalX);
    if (finalW > 0) {
        noteBox.x = finalX;
        noteBox.y = resolveMidiRowTop(layout, note.pitch);
        noteBox.width = finalW;
        noteBox.height = resolveMidiRowHeight(layout);
        visit(note, noteBox);
    }
};

/**
 * Calls `visit` for every note rectangle the clip draws, loop repeats included,
 * in iteration order. Scalars rather than objects: a clip can hold very many
 * notes and this runs every frame.
 */
export const forEachMidiNoteRect = <Note extends GeometryNote>(
    clip: InlineMidiTimingClip & { midiNotes: Note[] },
    frame: InlineMidiFrame,
    window: MidiPitchWindow,
    style: MidiNoteRectStyle,
    visit: MidiNoteVisitor<Note>
): void => {
    const clipDuration = clip.endBeat - clip.startBeat;
    if (clipDuration <= 0) {
        return;
    }
    const loopLen = clip.loopEnabled && clip.loopLength ? clip.loopLength : clipDuration;
    const midiOffset = clip.midiOffsetBeats ?? 0;
    const layout = resolveMidiNoteLayout(clipDuration, frame, window, style);

    const minBarBeats = frame.width > 0 ? (layout.minWidth * clipDuration) / frame.width : 0;
    const { first, last } = resolveLoopPasses(clip, clipDuration, loopLen, minBarBeats, style.visibleBeats);
    for (let pass = first; pass <= last; pass++) {
        const loopOffset = pass * loopLen;
        if (loopOffset >= clipDuration) {
            break;
        }
        for (const note of clip.midiNotes) {
            visitMidiNoteRect(layout, note, note.startBeat - midiOffset + loopOffset, visit);
        }
    }
};

/** The inline note area's pitch window, or null when the area is too short to be drawn. */
const resolveInlineWindow = (clip: InlineMidiGeometryClip, frame: InlineMidiFrame): MidiPitchWindow | null => {
    if (!isMidiFrameDrawable(frame) || clip.endBeat - clip.startBeat <= 0) {
        return null;
    }
    return resolveMidiPitchWindow(clip.midiNotes, true, frame.contentHeight);
};

/**
 * The pitch of the row at `pointerY`, or null above or below the note area. A
 * pointer click and a note hit both read the row from here, so the whole row
 * band belongs to its pitch; the gap a drawn bar leaves under itself is a
 * drawing detail, not a place a click can fall between rows.
 */
const resolvePitchRowAt = (window: MidiPitchWindow, frame: InlineMidiFrame, pointerY: number): number | null => {
    const depth = pointerY - frame.contentTop;
    if (depth < 0 || depth >= frame.contentHeight) {
        return null;
    }
    const row = Math.min(Math.floor(depth / window.rowHeight), window.pitchRange);
    return window.maxPitch - row;
};

/** The inline note drawn at the point, or null: a note of the pointer's pitch row whose bar spans the point in time. */
export const findInlineMidiNoteAt = (
    clip: InlineMidiGeometryClip,
    frame: InlineMidiFrame,
    pointerX: number,
    pointerY: number
): MidiNoteRect | null => {
    const window = resolveInlineWindow(clip, frame);
    if (!window) {
        return null;
    }
    const pitch = resolvePitchRowAt(window, frame, pointerY);
    if (pitch === null || frame.width <= 0) {
        return null;
    }
    const clipDuration = clip.endBeat - clip.startBeat;
    const pointerBeat = clip.startBeat + ((pointerX - frame.x) / frame.width) * clipDuration;
    const visibleBeats = { from: pointerBeat, to: pointerBeat };
    let found: MidiNoteRect | null = null;
    forEachMidiNoteRect(clip, frame, window, { inline: true, visibleBeats }, (note, { x, y, width, height }) => {
        if (found) {
            return;
        }
        if (note.pitch === pitch && pointerX >= x && pointerX <= x + width) {
            found = { noteId: note.id, pitch: note.pitch, x, y, width, height };
        }
    });
    return found;
};

/**
 * Inverse of the drawing law: the source beat and pitch row under a point in the
 * clip's note area. The beat is folded back through the loop length and
 * `midiOffsetBeats`, so a note stamped there is drawn under the pointer. Null
 * outside the note area; `pitch` is null when the pointer is outside the pitch rows.
 */
export const resolveInlineMidiPointer = (
    clip: InlineMidiGeometryClip,
    frame: InlineMidiFrame,
    pointerX: number,
    pointerY: number
): InlineMidiPointer | null => {
    const window = resolveInlineWindow(clip, frame);
    if (!window || frame.width <= 0) {
        return null;
    }
    const clipDuration = clip.endBeat - clip.startBeat;
    const clipBeat = Math.min(Math.max(((pointerX - frame.x) / frame.width) * clipDuration, 0), clipDuration);
    const pointerBeat = clip.startBeat + clipBeat;
    const noteBeat = resolveInlineNoteBeat(clip, pointerBeat);

    return { pointerBeat, noteBeat, pitch: resolvePitchRowAt(window, frame, pointerY) };
};
