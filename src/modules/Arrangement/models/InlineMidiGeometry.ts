import { isBeatInClipLoopWindow, resolveClipLoopOriginAdvance, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { loopPassNoteEndBeat, loopPassNoteOverflowBeats, loopPassNoteStartBeat } from '#/utils/loopPassNoteSegments';

import { type ClipRenderModel } from './TimelineRenderModel';

/** The clip fields that lay its loop passes on the timeline. */
type LoopedClipPlacement = Pick<
    ClipRenderModel,
    'startBeat' | 'endBeat' | 'loopEnabled' | 'loopLength' | 'loopOriginBeat'
>;

/** The clip fields that place its content in time. */
export type InlineMidiTimingClip = LoopedClipPlacement & Pick<ClipRenderModel, 'midiOffsetBeats'>;

/** The clip fields the inline MIDI geometry law reads. */
export type InlineMidiGeometryClip = InlineMidiTimingClip & Pick<ClipRenderModel, 'midiNotes'>;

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
 * `startBeat - midiOffsetBeats` from the clip start. While the clip loops it is
 * drawn as playback plays it: once in every pass of the loop's grid, and only
 * from inside the loop's window.
 */

/** A note area shorter than this is not drawn, so nothing in it can be hit. */
export const MIN_MIDI_CONTENT_HEIGHT = 4;

const CLIP_PADDING = 2;
const PREVIEW_HEADER_HEIGHT = 18;

/**
 * Where a MIDI clip's note area sits inside its track row: padded on every side
 * while inline editing, under the clip header otherwise. Every renderer and the
 * hit test place the area from here. `pixelScale` converts the CSS-pixel insets
 * for a renderer working in device pixels.
 */
export const resolveMidiClipFrame = (
    inline: boolean,
    x: number,
    width: number,
    trackY: number,
    trackHeight: number,
    pixelScale = 1
): InlineMidiFrame => {
    const top = (inline ? CLIP_PADDING : PREVIEW_HEADER_HEIGHT) * pixelScale;
    const bottom = CLIP_PADDING * pixelScale;
    return { x, width, contentTop: trackY + top, contentHeight: trackHeight - top - bottom };
};

/** False when the note area is too short to draw, so nothing in it can be hit. */
export const isMidiFrameDrawable = (frame: InlineMidiFrame, pixelScale = 1): boolean =>
    frame.contentHeight >= MIN_MIDI_CONTENT_HEIGHT * pixelScale;

/** Backstop for a degenerate loop length; a real loop never has this many passes in view. */
const MAX_VISIBLE_LOOP_PASSES = 4096;
const MIDDLE_C = 60;
const OCTAVE = 12;
const MAX_MIDI_PITCH = 127;
const INLINE_NOTE_MIN_WIDTH = 2;
const PREVIEW_NOTE_MIN_WIDTH = 1;

/** The pass grid a clip's loop plays on (`resolveClipLoopPassGrid`); a clip that does not loop is one pass. */
export const resolveDrawnPassGrid = (clip: LoopedClipPlacement) => {
    const { startBeat, endBeat, loopOriginBeat } = clip;
    const loopEnabled = clip.loopEnabled ?? false;
    const { iterationCount, loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: endBeat - startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled,
    });
    const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
        startBeat,
        endBeat,
        loopOriginBeat,
        loopEnabled,
        loopLengthBeats,
        iterationCount,
    });
    const advanceBeats = resolveClipLoopOriginAdvance({ startBeat, loopOriginBeat, loopEnabled });
    return { loopEnabled, loopLengthBeats, firstPassStartBeat, passCount, advanceBeats };
};

/**
 * Inverse of the drawing law along time: the source note beat drawn at an
 * arrangement beat. A beat before the clip start reads as the start. In a loop
 * the beat is folded back into its pass and carried back by the anchor's trim
 * advance, then shifted by `midiOffsetBeats`, so a note stored at the result is
 * drawn at `arrangementBeat` and is inside the loop's window.
 */
export const resolveInlineNoteBeat = (clip: InlineMidiTimingClip, arrangementBeat: number): number => {
    const clipDuration = clip.endBeat - clip.startBeat;
    const clipBeat = Math.min(Math.max(arrangementBeat - clip.startBeat, 0), clipDuration);
    const offset = clip.midiOffsetBeats ?? 0;
    if (!clip.loopEnabled || clipDuration <= 0) {
        return clipBeat + offset;
    }
    const { loopLengthBeats, firstPassStartBeat, advanceBeats } = resolveDrawnPassGrid(clip);
    const intoPass = loopPassNoteStartBeat(clip.startBeat - firstPassStartBeat + clipBeat, 0, loopLengthBeats);
    return intoPass - advanceBeats + offset;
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

type PassGrid = ReturnType<typeof resolveDrawnPassGrid>;

/**
 * Where in its pass the clip plays a note: its content beat while the clip does
 * not loop, its phase in the anchored loop while it does, or null when the
 * loop's window leaves it silent. One window object serves every note, so the
 * per-frame loop builds no window per note.
 */
const createNotePhaseReader = (clip: InlineMidiGeometryClip, grid: PassGrid) => {
    const midiOffset = clip.midiOffsetBeats ?? 0;
    const loopWindow = {
        relativeBeat: 0,
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopLengthBeats: grid.loopLengthBeats,
        loopEnabled: grid.loopEnabled,
    };
    return (noteStartBeat: number): number | null => {
        const relativeBeat = noteStartBeat - midiOffset;
        if (!grid.loopEnabled) {
            return relativeBeat;
        }
        loopWindow.relativeBeat = relativeBeat;
        if (!isBeatInClipLoopWindow(loopWindow)) {
            return null;
        }
        return loopPassNoteStartBeat(relativeBeat + grid.advanceBeats, 0, grid.loopLengthBeats);
    };
};

/**
 * The loop passes whose bars can touch the visible beats, edges included: a bar
 * in pass k spans [passStart + earliest, passStart + barEnd], and pass k stays
 * when that span meets [from, to]. `minBarBeats` is the beat length of the
 * minimum bar width, since a short note is drawn wider than its duration.
 * Bounded by the clip's own extent and the view, never a fixed pass count, so a
 * long clip on a short loop is drawn and hit in every repeat.
 */
const resolveLoopPasses = (
    clip: InlineMidiGeometryClip,
    grid: PassGrid,
    readNotePhase: (noteStartBeat: number) => number | null,
    minBarBeats: number,
    visibleBeats: MidiNoteRectStyle['visibleBeats']
): LoopPasses => {
    if (!grid.loopEnabled) {
        return { first: 0, last: 0 };
    }
    const loopLen = grid.loopLengthBeats;
    let earliest = Infinity;
    let barEnd = -Infinity;
    for (const note of clip.midiNotes) {
        const phase = readNotePhase(note.startBeat);
        if (phase === null) {
            continue;
        }
        // A tail that rings past the pass end is drawn from the pass head.
        const headTail = loopPassNoteOverflowBeats(phase, note.duration, 0, loopLen);
        earliest = Math.min(earliest, headTail > 0 ? 0 : phase);
        barEnd = Math.max(barEnd, phase + Math.max(note.duration, minBarBeats));
    }
    if (earliest === Infinity) {
        return { first: 0, last: -1 };
    }
    const lastInClip = grid.passCount - 1;
    if (!visibleBeats) {
        return { first: 0, last: Math.min(lastInClip, MAX_VISIBLE_LOOP_PASSES - 1) };
    }
    const firstPassOffset = grid.firstPassStartBeat - clip.startBeat;
    const from = visibleBeats.from - clip.startBeat - firstPassOffset;
    const to = visibleBeats.to - clip.startBeat - firstPassOffset;
    const first = Math.max(0, Math.ceil((from - barEnd) / loopLen));
    const last = Math.min(lastInClip, Math.floor((to - earliest) / loopLen));
    return { first, last: Math.min(last, first + MAX_VISIBLE_LOOP_PASSES - 1) };
};

/**
 * Calls `visit` for every note rectangle the clip draws, loop repeats included,
 * in iteration order. Scalars rather than objects: a clip can hold very many
 * notes and this runs every frame.
 */
export const forEachMidiNoteRect = (
    clip: InlineMidiGeometryClip,
    frame: InlineMidiFrame,
    window: MidiPitchWindow,
    style: MidiNoteRectStyle,
    visit: (
        note: InlineMidiGeometryClip['midiNotes'][number],
        x: number,
        y: number,
        width: number,
        height: number
    ) => void
): void => {
    const clipDuration = clip.endBeat - clip.startBeat;
    if (clipDuration <= 0) {
        return;
    }
    const { x: clipX, width: clipW, contentTop, contentHeight } = frame;
    const { minPitch, pitchRange } = window;
    const pixelScale = style.pixelScale ?? 1;
    const minWidth = (style.inline ? INLINE_NOTE_MIN_WIDTH : PREVIEW_NOTE_MIN_WIDTH) * pixelScale;
    const heightInset = (style.inline ? 1 : 0) * pixelScale;

    /** Draws one stretch of a note, `relStart` beats from the clip start, cut to the clip. */
    const visitBar = (note: InlineMidiGeometryClip['midiNotes'][number], relStart: number, duration: number) => {
        if (relStart >= clipDuration || relStart + duration <= 0) {
            return;
        }
        const nx = clipX + (relStart / clipDuration) * clipW;
        const nw = Math.max(minWidth, (duration / clipDuration) * clipW);
        const pitchNorm = (note.pitch - minPitch) / (pitchRange + 1);
        const ny = contentTop + contentHeight - (pitchNorm + 1 / (pitchRange + 1)) * contentHeight;
        const nh = Math.max(1, contentHeight / (pitchRange + 1)) - heightInset;
        const finalX = Math.max(nx, clipX);
        const finalW = Math.min(nw - (finalX - nx), clipX + clipW - finalX);
        if (nx < clipX + clipW && finalW > 0) {
            visit(note, finalX, ny, finalW, nh);
        }
    };

    const grid = resolveDrawnPassGrid(clip);
    const readNotePhase = createNotePhaseReader(clip, grid);
    const minBarBeats = clipW > 0 ? (minWidth * clipDuration) / clipW : 0;
    const { first, last } = resolveLoopPasses(clip, grid, readNotePhase, minBarBeats, style.visibleBeats);
    for (let pass = first; pass <= last; pass++) {
        const passStart = grid.firstPassStartBeat - clip.startBeat + pass * grid.loopLengthBeats;
        for (const note of clip.midiNotes) {
            const phase = readNotePhase(note.startBeat);
            if (phase === null) {
                continue;
            }
            if (!grid.loopEnabled) {
                visitBar(note, phase, note.duration);
                continue;
            }
            // A pass cuts a note at its end and strikes the tail again on its head, as playback does.
            const inPassEnd = loopPassNoteEndBeat(phase, note.duration, 0, grid.loopLengthBeats);
            visitBar(note, passStart + phase, Math.min(note.duration, inPassEnd - phase));
            const headTail = loopPassNoteOverflowBeats(phase, note.duration, 0, grid.loopLengthBeats);
            if (headTail > 0) {
                visitBar(note, passStart, headTail);
            }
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
    forEachMidiNoteRect(clip, frame, window, { inline: true, visibleBeats }, (note, x, y, width, height) => {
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
