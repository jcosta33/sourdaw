import { clampMidiData7 } from '#/utils/midiData';
import { formatMidiNoteName } from '#/utils/noteNames';
import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { beatToPianoRollX } from '../../helpers/audibleNoteWindow';
import { getPaintedNoteHeight, getPaintedNoteLeft, getPaintedNoteWidth } from '../../helpers/pianoRollConstants';

import { DEFAULT_CLIP_COLOR, type NotePalette, getNotePalette } from './notePalette';
import {
    type PianoRollClipWindow,
    type PianoRollDragPreview,
    type PianoRollRenderTrack,
    type ViewportRange,
    isSpanVisible,
} from './pianoRollGeometry';

const NOTE_RADIUS = 2;
const EDGE_WIDTH = 1;
const SELECTED_EDGE_WIDTH = 1.5;
const POINTED_END_WIDTH = 4;
const POINTED_MIN_WIDTH = 12;
const LABEL_MIN_ROW_HEIGHT = 14;
const LABEL_MIN_WIDTH = 26;

type NoteDisplay = { pitch: number; startBeat: number; duration: number };

function resolveNoteDisplay(note: MidiNote, dragPreview: PianoRollDragPreview, originBeat = 0): NoteDisplay {
    const display: NoteDisplay = {
        pitch: note.pitch,
        startBeat: note.startBeat,
        duration: note.duration,
    };
    if (!dragPreview || !dragPreview.noteIds.has(note.id)) {
        return display;
    }
    const beatOverride = dragPreview.beatOverride?.get(note.id);
    if (beatOverride !== undefined) {
        display.startBeat = beatOverride.beat;
        display.duration = beatOverride.duration;
        return display;
    }
    const durationOverride = dragPreview.durationOverride?.get(note.id);
    if (durationOverride !== undefined) {
        display.duration = durationOverride;
        return display;
    }
    display.startBeat = Math.max(originBeat, note.startBeat + dragPreview.beatDelta);
    display.pitch = clampMidiData7(note.pitch + dragPreview.pitchDelta);
    return display;
}

function isHeldByGesture(note: MidiNote, dragPreview: PianoRollDragPreview): boolean {
    if (!dragPreview) {
        return false;
    }
    return dragPreview.noteIds.has(note.id) || dragPreview.isHeld?.(note) === true;
}

type NoteRect = { left: number; top: number; width: number; height: number };

type NoteRectInput = {
    display: NoteDisplay;
    row: number;
    beatWidth: number;
    rowHeight: number;
    originBeat?: number;
};

function resolveNoteRect({ display, row, beatWidth, rowHeight, originBeat = 0 }: NoteRectInput): NoteRect {
    return {
        left: getPaintedNoteLeft(display.startBeat, beatWidth, originBeat),
        top: row * rowHeight + 0.5,
        width: getPaintedNoteWidth(display.duration * beatWidth),
        height: getPaintedNoteHeight(rowHeight),
    };
}

type NoteBody = NoteRect & {
    ctx: CanvasRenderingContext2D;
    fill: string;
    edge: string;
    edgeWidth: number;
};

function paintNoteBody(body: NoteBody): void {
    const { ctx, left, top, width, height, fill, edge, edgeWidth } = body;
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(left, top, width, height, NOTE_RADIUS);
    ctx.fill();

    const inset = edgeWidth / 2;
    ctx.strokeStyle = edge;
    ctx.lineWidth = edgeWidth;
    ctx.beginPath();
    ctx.roundRect(left + inset, top + inset, width - edgeWidth, height - edgeWidth, NOTE_RADIUS - inset);
    ctx.stroke();
}

export type GhostNotesInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    beatWidth: number;
    midiNotesByClipId: Record<string, MidiNote[]> | null;
    tracks: readonly PianoRollRenderTrack[];
    trackId: string;
    clipId: string;
    view: ViewportRange;
    rowHeight: number;
    originBeat?: number;
};

function drawGhostNote(input: GhostNotesInput, note: MidiNote): void {
    const { ctx, pitchToRow, beatWidth, view, rowHeight, originBeat = 0 } = input;
    const row = pitchToRow.get(note.pitch) ?? -1;
    if (row === -1) {
        return;
    }
    if (!isSpanVisible({ startBeat: note.startBeat, duration: note.duration, beatWidth, view, originBeat })) {
        return;
    }
    const top = row * rowHeight + Math.round(rowHeight / 2) - 1;
    ctx.fillRect(
        beatToPianoRollX(note.startBeat, beatWidth, originBeat) + 1,
        top,
        Math.max(3, note.duration * beatWidth - 2),
        1.5
    );
}

function drawGhostTrack(input: GhostNotesInput, track: PianoRollRenderTrack, skipPrimaryClip: boolean): void {
    for (const clip of track.clips) {
        if (clip.type !== 'midi') {
            continue;
        }
        if (skipPrimaryClip && clip.id === input.clipId) {
            continue;
        }
        const notes = input.midiNotesByClipId?.[clip.id];
        if (!notes) {
            continue;
        }
        input.ctx.fillStyle = getNotePalette(clip.color || track.color).ghost;
        for (const note of notes) {
            drawGhostNote(input, note);
        }
    }
}

export function drawGhostNotes(input: GhostNotesInput): void {
    for (const otherTrack of input.tracks) {
        if (otherTrack.kind !== 'midi' || otherTrack.id === input.trackId) {
            continue;
        }
        drawGhostTrack(input, otherTrack, false);
    }

    const activeTrack = input.tracks.find((track) => track.id === input.trackId);
    if (activeTrack) {
        drawGhostTrack(input, activeTrack, true);
    }
}

type ClipNotesInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    beatWidth: number;
    selectedNoteIds: Set<string>;
    view: ViewportRange;
    dragPreview: PianoRollDragPreview;
    rowHeight: number;
    /** The colour of the row a pitch is drawn on, which parts notes that touch. */
    rowColorFor: (pitch: number) => string;
    pointedNoteId: string | null;
    /** The primary clip's audible beats, outside which the grid is veiled. */
    audibleWindow: PianoRollClipWindow | undefined;
    originBeat?: number;
};

type ClipNoteStyle = { palette: NotePalette; edge: string; labelled: boolean };

type NoteColors = { fill: string; labelInk: string; edge: string };

type NoteState = { selected: boolean; dragged: boolean };

function resolveNoteColors(note: MidiNote, style: ClipNoteStyle, { selected, dragged }: NoteState): NoteColors {
    const { palette } = style;
    const velocity = clampMidiData7(Math.round(note.velocity));
    const fills = selected ? palette.selectedFills : palette.fills;
    const labelInks = selected ? palette.selectedLabelInks : palette.labelInks;
    let edge = selected ? palette.selectedEdge : style.edge;
    if (dragged) {
        edge = resolveToken('--color-piano-roll-ink', '#f0ece7');
    }
    return {
        fill: fills[velocity] ?? palette.edge,
        labelInk: labelInks[velocity] ?? '#ffffff',
        edge,
    };
}

function paintPointedEnds(ctx: CanvasRenderingContext2D, rect: NoteRect): void {
    if (rect.width < POINTED_MIN_WIDTH) {
        return;
    }
    ctx.fillStyle = resolveToken('--color-piano-roll-note-pointed', 'rgba(255, 255, 255, 0.3)');
    ctx.fillRect(rect.left, rect.top, POINTED_END_WIDTH, rect.height);
    ctx.fillRect(rect.left + rect.width - POINTED_END_WIDTH, rect.top, POINTED_END_WIDTH, rect.height);
}

function paintNoteName(ctx: CanvasRenderingContext2D, rect: NoteRect, pitch: number): void {
    ctx.fillText(formatMidiNoteName(pitch) ?? '', rect.left + 5, rect.top + rect.height / 2 + 4);
}

/** A strip in the row's own colour would show on the veil and cut the line at the window's edge. */
function isOnVeiledGround(startBeat: number, audibleWindow: PianoRollClipWindow | undefined): boolean {
    return audibleWindow !== undefined && (startBeat <= audibleWindow.startBeat || startBeat >= audibleWindow.endBeat);
}

function drawClipNote(input: ClipNotesInput, note: MidiNote, style: ClipNoteStyle): void {
    const originBeat = input.originBeat ?? 0;
    const display = resolveNoteDisplay(note, input.dragPreview, originBeat);
    const row = input.pitchToRow.get(display.pitch) ?? -1;
    if (row === -1) {
        return;
    }
    if (
        !isSpanVisible({
            startBeat: display.startBeat,
            duration: display.duration,
            beatWidth: input.beatWidth,
            view: input.view,
            originBeat,
        })
    ) {
        return;
    }
    const { ctx, rowHeight } = input;
    const rect = resolveNoteRect({ display, row, beatWidth: input.beatWidth, rowHeight, originBeat });
    const selected = input.selectedNoteIds.has(note.id);
    const dragged = isHeldByGesture(note, input.dragPreview);
    const colors = resolveNoteColors(note, style, { selected, dragged });

    if (!isOnVeiledGround(display.startBeat, input.audibleWindow)) {
        ctx.fillStyle = input.rowColorFor(display.pitch);
        ctx.fillRect(rect.left - 1, rect.top, 1.5, rect.height);
    }

    paintNoteBody({
        ctx,
        ...rect,
        fill: colors.fill,
        edge: colors.edge,
        edgeWidth: selected ? SELECTED_EDGE_WIDTH : EDGE_WIDTH,
    });

    if (note.id === input.pointedNoteId) {
        paintPointedEnds(ctx, rect);
    }
    if (style.labelled && rowHeight >= LABEL_MIN_ROW_HEIGHT && rect.width >= LABEL_MIN_WIDTH) {
        ctx.fillStyle = colors.labelInk;
        paintNoteName(ctx, rect, display.pitch);
    }
}

function resolveClipColor(tracks: readonly PianoRollRenderTrack[], clipId: string): string {
    for (const track of tracks) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return clip.color || track.color;
        }
    }
    return DEFAULT_CLIP_COLOR;
}

export type OpenedClipNotesInput = ClipNotesInput & {
    notesByClipId: Record<string, MidiNote[]>;
    tracks: readonly PianoRollRenderTrack[];
    primaryClipId: string;
    openedClipIds: string[];
};

/**
 * A9: Draw notes from other clips that are simultaneously open in the piano roll.
 * These notes are editable (not read-only ghost notes), so they are drawn as notes.
 */
export function drawOpenedClipNotes(input: OpenedClipNotesInput): void {
    for (const openedId of input.openedClipIds) {
        if (openedId === input.primaryClipId) {
            continue;
        }
        const openedNotes = input.notesByClipId[openedId];
        if (!openedNotes) {
            continue;
        }
        const palette = getNotePalette(resolveClipColor(input.tracks, openedId));
        for (const note of openedNotes) {
            drawClipNote(input, note, { palette, edge: palette.otherClipEdge, labelled: false });
        }
    }
}

type ActiveClip = {
    tracks: readonly PianoRollRenderTrack[] | null;
    trackId: string;
    clipId: string;
};

function resolveActiveClipColor({ tracks, trackId, clipId }: ActiveClip): string {
    const activeTrack = tracks?.find((track) => track.id === trackId);
    const activeClip = activeTrack?.clips.find((clip) => clip.id === clipId);
    return activeClip?.color || activeTrack?.color || DEFAULT_CLIP_COLOR;
}

export type ActiveNotesInput = ClipNotesInput & ActiveClip & { notes: MidiNote[] };

export function drawActiveNotes(input: ActiveNotesInput): void {
    const palette = getNotePalette(resolveActiveClipColor(input));
    input.ctx.font = canvasFont({ family: 'sans', sizePx: 11 });

    for (const note of input.notes) {
        drawClipNote(input, note, { palette, edge: palette.edge, labelled: true });
    }
}

type NotePreviewInput = ActiveClip & {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    beatWidth: number;
    preview: { beat: number; pitch: number; duration: number } | null;
    velocity: number;
    rowHeight: number;
    originBeat?: number;
};

/** The note being drawn: filled like the note it will become, framed in ink. */
export function drawNotePreview(input: NotePreviewInput): void {
    const { ctx, pitchToRow, beatWidth, preview, rowHeight, originBeat = 0 } = input;
    if (!preview) {
        return;
    }
    const row = pitchToRow.get(preview.pitch) ?? -1;
    if (row === -1) {
        return;
    }
    const palette = getNotePalette(resolveActiveClipColor(input));
    const display = { pitch: preview.pitch, startBeat: preview.beat, duration: preview.duration };

    paintNoteBody({
        ctx,
        ...resolveNoteRect({ display, row, beatWidth, rowHeight, originBeat }),
        fill: palette.fills[clampMidiData7(Math.round(input.velocity))] ?? palette.edge,
        edge: resolveToken('--color-piano-roll-ink', '#f0ece7'),
        edgeWidth: EDGE_WIDTH,
    });
}
