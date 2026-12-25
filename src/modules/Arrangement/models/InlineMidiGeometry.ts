import {
    CLIP_LOOP_WINDOW_BEAT_TOLERANCE,
    LOOP_MODULO_NOISE_TOLERANCE,
    isBeatInClipLoopWindow,
    positiveLoopModulo,
    resolveClipLoopAnchorGeometry,
    resolveClipLoopOriginAdvance,
    resolveClipLoopPassGrid,
    type ClipLoopAnchorGeometry,
} from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import {
    loopPassNoteEndBeat,
    loopPassNoteOverflowBeats,
    loopPassProducedNoteStartBeat,
    placeClipContentBeat,
} from '#/utils/loopPassNoteSegments';

import { type ClipRenderModel } from './TimelineRenderModel';

/** The clip fields that place its content in time. */
export type InlineMidiTimingClip = Pick<
    ClipRenderModel,
    'startBeat' | 'endBeat' | 'loopEnabled' | 'loopLength' | 'loopOriginBeat' | 'midiOffsetBeats'
>;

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
 * Note `startBeat` is clip-relative source time. While unlooped a note is drawn
 * at `startBeat - midiOffsetBeats` from the clip start; while looped it follows
 * the same loop-window membership, anchor pass grid, and pass wrapping law as
 * playback (`projectMidiClipPlayback`).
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
const LOOP_FOLD_EPSILON = 1e-9;

type ResolvedLoopContext = {
    loopLen: number;
    grid: ReturnType<typeof resolveClipLoopPassGrid>;
    anchorGeometry: ClipLoopAnchorGeometry | undefined;
};

const resolveLoopContext = (clip: InlineMidiTimingClip, clipDuration: number): ResolvedLoopContext | null => {
    if (!clip.loopEnabled || clipDuration <= 0) {
        return null;
    }
    const expansion = projectClipLoopExpansion({
        clipDurationBeats: clipDuration,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const loopLen = expansion.loopLengthBeats;
    if (!(loopLen > 0)) {
        return null;
    }
    const loopAdvanceBeats = resolveClipLoopOriginAdvance({
        startBeat: clip.startBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
    });
    const grid = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
        loopLengthBeats: loopLen,
        iterationCount: expansion.iterationCount,
    });
    let anchorGeometry: ClipLoopAnchorGeometry | undefined;
    if (loopAdvanceBeats !== 0) {
        anchorGeometry = resolveClipLoopAnchorGeometry({
            clipStartBeat: clip.startBeat,
            midiOffsetBeats: clip.midiOffsetBeats ?? 0,
            loopLengthBeats: loopLen,
            loopAdvanceBeats,
        });
    }
    return { loopLen, grid, anchorGeometry };
};

const snapLoopFold = (folded: number, loopLen: number): number => (loopLen - folded < LOOP_FOLD_EPSILON ? 0 : folded);

/**
 * Inverse of the drawing law along time: the source note beat drawn at an
 * arrangement beat. A beat before the clip start reads as the start. While
 * looped, the beat folds back onto the loop region on the anchor pass grid
 * (or `[0, loopLength)` for an unanchored clip) so a note stored at the
 * result is drawn at `arrangementBeat`.
 */
export const resolveInlineNoteBeat = (clip: InlineMidiTimingClip, arrangementBeat: number): number => {
    const clipDuration = clip.endBeat - clip.startBeat;
    const clipBeat = Math.min(Math.max(arrangementBeat - clip.startBeat, 0), clipDuration);
    const offset = clip.midiOffsetBeats ?? 0;
    const loop = resolveLoopContext(clip, clipDuration);
    if (!loop) {
        return clipBeat + offset;
    }
    if (loop.anchorGeometry) {
        const inLoop = positiveLoopModulo(clip.startBeat + clipBeat - loop.grid.firstPassStartBeat, loop.loopLen);
        return loop.anchorGeometry.regionStartBeat + snapLoopFold(inLoop, loop.loopLen);
    }
    const folded = positiveLoopModulo(clipBeat, loop.loopLen);
    const snapped = snapLoopFold(folded, loop.loopLen);
    const base = Math.floor(offset / loop.loopLen) * loop.loopLen;
    return base + positiveLoopModulo(snapped + (offset - base), loop.loopLen);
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

const anchorClosingTolerance = (remainderBeats: number): number => {
    if (remainderBeats > CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
        return CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
    }
    if (remainderBeats > LOOP_MODULO_NOISE_TOLERANCE) {
        return LOOP_MODULO_NOISE_TOLERANCE;
    }
    return 0;
};

const resolveAnchorPassEntryBeat = (input: {
    clipStartBeat: number;
    clipEndBeat: number;
    iterationStartBeat: number;
    firstPassStartBeat: number;
    loopLengthBeats: number;
}): number => {
    const passIndex = Math.round((input.iterationStartBeat - input.firstPassStartBeat) / input.loopLengthBeats);
    const entryBeat = input.clipStartBeat + passIndex * input.loopLengthBeats;
    if (entryBeat >= input.clipEndBeat - LOOP_MODULO_NOISE_TOLERANCE && entryBeat < input.clipEndBeat) {
        return input.clipEndBeat;
    }
    return entryBeat;
};

const isWrappedSubNoiseSegment = (input: {
    anchorGeometry: ClipLoopAnchorGeometry | undefined;
    eventStartBeat: number;
    clipEndBeat: number;
    iterationStartBeat: number;
    loopLengthBeats: number;
}): boolean => {
    const { anchorGeometry } = input;
    if (!anchorGeometry?.headOnSeam || anchorGeometry.remainderBeats <= 0) {
        return false;
    }
    const wrappedEndBeat = anchorGeometry.regionStartBeat + anchorGeometry.remainderBeats;
    const isWrappedEvent =
        input.eventStartBeat < anchorGeometry.entryOffsetBeat &&
        input.eventStartBeat < wrappedEndBeat - anchorClosingTolerance(anchorGeometry.remainderBeats);
    if (!isWrappedEvent) {
        return false;
    }
    const headSegmentEndBeats = input.loopLengthBeats - anchorGeometry.remainderBeats;
    const passSpanBeats =
        Math.min(input.clipEndBeat, input.iterationStartBeat + input.loopLengthBeats) - input.iterationStartBeat;
    return passSpanBeats - headSegmentEndBeats <= LOOP_MODULO_NOISE_TOLERANCE;
};

const resolveNoteTimelineStartBeat = (input: {
    noteStartBeat: number;
    anchorGeometry: ClipLoopAnchorGeometry | undefined;
    iterationStartBeat: number;
    clipStartBeat: number;
    clipEndBeat: number;
    loopLen: number;
    midiOffset: number;
}): number => {
    const { anchorGeometry, noteStartBeat, iterationStartBeat, clipStartBeat, clipEndBeat, loopLen, midiOffset } =
        input;
    if (!anchorGeometry) {
        return placeClipContentBeat(noteStartBeat, iterationStartBeat, midiOffset);
    }
    const entryInput = {
        clipStartBeat,
        clipEndBeat,
        iterationStartBeat,
        firstPassStartBeat: anchorGeometry.firstPassStartBeat,
        loopLengthBeats: loopLen,
    };
    if (noteStartBeat >= anchorGeometry.entryOffsetBeat) {
        return placeClipContentBeat(
            noteStartBeat,
            resolveAnchorPassEntryBeat(entryInput),
            anchorGeometry.entryOffsetBeat
        );
    }
    if (anchorGeometry.remainderBeats > 0) {
        const wrappedEndBeat = anchorGeometry.regionStartBeat + anchorGeometry.remainderBeats;
        if (noteStartBeat >= wrappedEndBeat - anchorClosingTolerance(anchorGeometry.remainderBeats)) {
            return resolveAnchorPassEntryBeat(entryInput);
        }
    }
    if (anchorGeometry.remainderBeats === 0) {
        return resolveAnchorPassEntryBeat(entryInput);
    }
    let wrappedStartBeat = iterationStartBeat;
    if (anchorGeometry.headOnSeam && anchorGeometry.remainderBeats > 0) {
        wrappedStartBeat = iterationStartBeat + (loopLen - anchorGeometry.remainderBeats);
    }
    if (noteStartBeat < anchorGeometry.regionStartBeat) {
        return wrappedStartBeat;
    }
    return placeClipContentBeat(noteStartBeat, wrappedStartBeat, anchorGeometry.regionStartBeat);
};

const resolveVisiblePassRange = (
    loop: ResolvedLoopContext,
    minBarBeats: number,
    visibleBeats: MidiNoteRectStyle['visibleBeats']
): { first: number; last: number } => {
    const lastInClip = loop.grid.passCount - 1;
    if (!visibleBeats) {
        return { first: 0, last: Math.min(lastInClip, MAX_VISIBLE_LOOP_PASSES - 1) };
    }
    const first = Math.max(
        0,
        Math.ceil(
            (visibleBeats.from - loop.loopLen - minBarBeats - loop.grid.firstPassStartBeat) / loop.loopLen -
                LOOP_MODULO_NOISE_TOLERANCE
        )
    );
    const last = Math.min(
        lastInClip,
        Math.floor((visibleBeats.to - loop.grid.firstPassStartBeat) / loop.loopLen + LOOP_MODULO_NOISE_TOLERANCE)
    );
    return { first, last: Math.min(last, first + MAX_VISIBLE_LOOP_PASSES - 1) };
};

const shouldPreserveSubToleranceStart = (input: {
    anchorGeometry: ClipLoopAnchorGeometry | undefined;
    noteStartBeat: number;
    rawStart: number;
    iterationStartBeat: number;
    loopLen: number;
}): boolean => {
    const { anchorGeometry } = input;
    if (!anchorGeometry?.headOnSeam || anchorGeometry.remainderBeats <= 0) {
        return false;
    }
    const wrappedEndBeat = anchorGeometry.regionStartBeat + anchorGeometry.remainderBeats;
    return (
        input.noteStartBeat < anchorGeometry.entryOffsetBeat &&
        input.noteStartBeat < wrappedEndBeat - anchorClosingTolerance(anchorGeometry.remainderBeats) &&
        input.rawStart >= input.iterationStartBeat &&
        input.rawStart < input.iterationStartBeat + input.loopLen
    );
};

type NoteSegmentEmitter = (
    note: InlineMidiGeometryClip['midiNotes'][number],
    segStartBeat: number,
    segDurationBeats: number
) => void;

const emitLoopedNotePass = (input: {
    clip: InlineMidiGeometryClip;
    loop: ResolvedLoopContext;
    iterationStartBeat: number;
    passEndBeat: number;
    midiOffset: number;
    emitSegment: NoteSegmentEmitter;
}): void => {
    const { clip, loop, iterationStartBeat, passEndBeat, midiOffset, emitSegment } = input;
    for (const note of clip.midiNotes) {
        if (
            !isBeatInClipLoopWindow({
                relativeBeat: note.startBeat - midiOffset,
                startBeat: clip.startBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopLengthBeats: loop.loopLen,
                loopEnabled: true,
            })
        ) {
            continue;
        }
        if (
            isWrappedSubNoiseSegment({
                anchorGeometry: loop.anchorGeometry,
                eventStartBeat: note.startBeat,
                clipEndBeat: clip.endBeat,
                iterationStartBeat,
                loopLengthBeats: loop.loopLen,
            })
        ) {
            continue;
        }
        const rawStart = resolveNoteTimelineStartBeat({
            noteStartBeat: note.startBeat,
            anchorGeometry: loop.anchorGeometry,
            iterationStartBeat,
            clipStartBeat: clip.startBeat,
            clipEndBeat: clip.endBeat,
            loopLen: loop.loopLen,
            midiOffset,
        });
        const preserveStart = shouldPreserveSubToleranceStart({
            anchorGeometry: loop.anchorGeometry,
            noteStartBeat: note.startBeat,
            rawStart,
            iterationStartBeat,
            loopLen: loop.loopLen,
        });
        let wrappedStart = rawStart;
        if (!preserveStart) {
            wrappedStart = loopPassProducedNoteStartBeat(rawStart, iterationStartBeat, loop.loopLen);
        }
        const inPassEnd = Math.min(
            passEndBeat,
            loopPassNoteEndBeat(wrappedStart, note.duration, iterationStartBeat, loop.loopLen)
        );
        const overflowBeats = loopPassNoteOverflowBeats(wrappedStart, note.duration, iterationStartBeat, loop.loopLen);
        if (overflowBeats > 0) {
            emitSegment(note, iterationStartBeat, Math.min(overflowBeats, passEndBeat - iterationStartBeat));
        }
        if (inPassEnd > wrappedStart) {
            emitSegment(note, wrappedStart, inPassEnd - wrappedStart);
        } else if (note.duration === 0 && wrappedStart >= iterationStartBeat && wrappedStart < passEndBeat) {
            emitSegment(note, wrappedStart, 0);
        }
    }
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
    if (clipDuration <= 0 || clip.midiNotes.length === 0) {
        return;
    }
    const { x: clipX, width: clipW, contentTop, contentHeight } = frame;
    const { minPitch, pitchRange } = window;
    const midiOffset = clip.midiOffsetBeats ?? 0;
    const pixelScale = style.pixelScale ?? 1;
    const minWidth = (style.inline ? INLINE_NOTE_MIN_WIDTH : PREVIEW_NOTE_MIN_WIDTH) * pixelScale;
    const heightInset = (style.inline ? 1 : 0) * pixelScale;
    const nh = Math.max(1, contentHeight / (pitchRange + 1)) - heightInset;
    const minBarBeats = clipW > 0 ? (minWidth * clipDuration) / clipW : 0;

    const emitSegment: NoteSegmentEmitter = (note, segStartBeat, segDurationBeats) => {
        if (
            style.visibleBeats &&
            (segStartBeat > style.visibleBeats.to ||
                segStartBeat + Math.max(segDurationBeats, minBarBeats) < style.visibleBeats.from)
        ) {
            return;
        }
        const relStart = segStartBeat - clip.startBeat;
        const endsBeforeClip = segDurationBeats > 0 ? relStart + segDurationBeats <= 0 : relStart < 0;
        if (relStart >= clipDuration || endsBeforeClip) {
            return;
        }
        const nx = clipX + (relStart / clipDuration) * clipW;
        if (nx >= clipX + clipW) {
            return;
        }
        const nw = Math.max(minWidth, (segDurationBeats / clipDuration) * clipW);
        const pitchNorm = (note.pitch - minPitch) / (pitchRange + 1);
        const ny = contentTop + contentHeight - (pitchNorm + 1 / (pitchRange + 1)) * contentHeight;
        const finalX = Math.max(nx, clipX);
        const finalW = Math.min(nw - (finalX - nx), clipX + clipW - finalX);
        if (finalW > 0) {
            visit(note, finalX, ny, finalW, nh);
        }
    };

    const loop = resolveLoopContext(clip, clipDuration);
    if (!loop) {
        for (const note of clip.midiNotes) {
            emitSegment(note, clip.startBeat + note.startBeat - midiOffset, note.duration);
        }
        return;
    }

    const { first, last } = resolveVisiblePassRange(loop, minBarBeats, style.visibleBeats);
    for (let pass = first; pass <= last; pass++) {
        const iterationStartBeat = loop.grid.firstPassStartBeat + pass * loop.loopLen;
        if (iterationStartBeat > clip.startBeat && iterationStartBeat >= clip.endBeat - LOOP_MODULO_NOISE_TOLERANCE) {
            break;
        }
        emitLoopedNotePass({
            clip,
            loop,
            iterationStartBeat,
            passEndBeat: Math.min(clip.endBeat, iterationStartBeat + loop.loopLen),
            midiOffset,
            emitSegment,
        });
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
