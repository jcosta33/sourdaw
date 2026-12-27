import { clampMidiData7 } from '#/utils/midiData';
import { canvasFont } from '#/utils/UI/canvasFont';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import {
    NOTE_INSET_X,
    NOTE_NAMES,
    brightenColor,
    colorWithAlpha,
    getPaintedNoteWidth,
} from '../../helpers/pianoRollConstants';

import {
    type PianoRollDragPreview,
    type PianoRollRenderTrack,
    type ViewportRange,
    isSpanVisible,
} from './pianoRollGeometry';

type NoteDisplay = { pitch: number; startBeat: number; duration: number };

function resolveNoteDisplay(note: MidiNote, dragPreview: PianoRollDragPreview): NoteDisplay {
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
    display.startBeat = Math.max(0, note.startBeat + dragPreview.beatDelta);
    display.pitch = clampMidiData7(note.pitch + dragPreview.pitchDelta);
    return display;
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
};

type GhostNoteInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    beatWidth: number;
    note: MidiNote;
    color: string;
    fillAlpha: number;
    strokeAlpha: number;
    view: ViewportRange;
    rowHeight: number;
};

function drawGhostNote(input: GhostNoteInput): void {
    const { ctx, pitchToRow, note, beatWidth, color, fillAlpha, strokeAlpha, view, rowHeight } = input;
    const row = pitchToRow.get(note.pitch) ?? -1;
    if (row === -1) {
        return;
    }
    if (!isSpanVisible(note.startBeat, note.duration, beatWidth, view)) {
        return;
    }
    const x = note.startBeat * beatWidth;
    const y = row * rowHeight;
    const w = note.duration * beatWidth;

    ctx.fillStyle = colorWithAlpha(color, fillAlpha);
    ctx.beginPath();
    ctx.roundRect(x + NOTE_INSET_X, y + 1, getPaintedNoteWidth(w), rowHeight - 2, 2);
    ctx.fill();

    ctx.strokeStyle = colorWithAlpha(color, strokeAlpha);
    ctx.lineWidth = 0.5;
    ctx.stroke();
}

type GhostTrackInput = {
    input: GhostNotesInput;
    track: PianoRollRenderTrack;
    fillAlpha: number;
    strokeAlpha: number;
    skipPrimaryClip: boolean;
};

function drawGhostTrack(input: GhostTrackInput): void {
    const { input: ghostInput, track, fillAlpha, strokeAlpha, skipPrimaryClip } = input;
    for (const clip of track.clips) {
        if (clip.type !== 'midi') {
            continue;
        }
        if (skipPrimaryClip && clip.id === ghostInput.clipId) {
            continue;
        }
        const notes = ghostInput.midiNotesByClipId?.[clip.id];
        if (!notes) {
            continue;
        }
        const color = clip.color || track.color;
        for (const note of notes) {
            drawGhostNote({
                ctx: ghostInput.ctx,
                pitchToRow: ghostInput.pitchToRow,
                beatWidth: ghostInput.beatWidth,
                note,
                color,
                fillAlpha,
                strokeAlpha,
                view: ghostInput.view,
                rowHeight: ghostInput.rowHeight,
            });
        }
    }
}

export function drawGhostNotes(input: GhostNotesInput): void {
    for (const otherTrack of input.tracks) {
        if (otherTrack.kind !== 'midi' || otherTrack.id === input.trackId) {
            continue;
        }
        drawGhostTrack({ input, track: otherTrack, fillAlpha: 0.06, strokeAlpha: 0.1, skipPrimaryClip: false });
    }

    const activeTrack = input.tracks.find((track) => track.id === input.trackId);
    if (activeTrack) {
        drawGhostTrack({ input, track: activeTrack, fillAlpha: 0.08, strokeAlpha: 0.12, skipPrimaryClip: true });
    }
}

export type OpenedClipNotesInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    beatWidth: number;
    notesByClipId: Record<string, MidiNote[]>;
    tracks: readonly PianoRollRenderTrack[];
    primaryClipId: string;
    openedClipIds: string[];
    selectedNoteIds: Set<string>;
    view: ViewportRange;
    dragPreview: PianoRollDragPreview;
    rowHeight: number;
};

function resolveClipColor(tracks: readonly PianoRollRenderTrack[], clipId: string): string {
    let clipColor = 'oklch(0.7 0.12 250)';
    for (const track of tracks) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            clipColor = clip.color || track.color;
            break;
        }
    }
    return clipColor;
}

type OpenedClipNoteInput = {
    input: OpenedClipNotesInput;
    note: MidiNote;
    clipColor: string;
};

function drawOpenedClipNote({ input, note, clipColor }: OpenedClipNoteInput): void {
    const display = resolveNoteDisplay(note, input.dragPreview);
    const row = input.pitchToRow.get(display.pitch) ?? -1;
    if (row === -1) {
        return;
    }
    if (!isSpanVisible(display.startBeat, display.duration, input.beatWidth, input.view)) {
        return;
    }
    const { ctx, beatWidth, rowHeight, selectedNoteIds } = input;
    const x = display.startBeat * beatWidth;
    const y = row * rowHeight;
    const w = display.duration * beatWidth;
    const isSelected = selectedNoteIds.has(note.id);
    const fillAlpha = isSelected ? 0.75 : 0.5;
    const strokeAlpha = isSelected ? 0.9 : 0.65;
    ctx.fillStyle = colorWithAlpha(clipColor, fillAlpha);
    ctx.beginPath();
    ctx.roundRect(x + NOTE_INSET_X, y + 1, getPaintedNoteWidth(w), rowHeight - 2, 2);
    ctx.fill();
    ctx.strokeStyle = colorWithAlpha(clipColor, strokeAlpha);
    ctx.lineWidth = isSelected ? 1 : 0.5;
    ctx.stroke();
}

/**
 * A9: Draw notes from other clips that are simultaneously open in the piano roll.
 * These notes are editable (not read-only ghost notes) so they render at higher opacity.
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
        const clipColor = resolveClipColor(input.tracks, openedId);
        for (const note of openedNotes) {
            drawOpenedClipNote({ input, note, clipColor });
        }
    }
}

export type ActiveNotesInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    notes: MidiNote[];
    beatWidth: number;
    selectedNoteIds: Set<string>;
    tracks: readonly PianoRollRenderTrack[] | null;
    trackId: string;
    clipId: string;
    view: ViewportRange;
    dragPreview: PianoRollDragPreview;
    rowHeight: number;
};

type ActiveNoteInput = {
    ctx: CanvasRenderingContext2D;
    note: MidiNote;
    display: NoteDisplay;
    row: number;
    beatWidth: number;
    rowHeight: number;
    selected: boolean;
    clipColor: string;
    selectedColor: string;
};

function drawActiveNote(input: ActiveNoteInput): void {
    const { ctx, note, display, row, beatWidth, rowHeight, selected, clipColor, selectedColor } = input;
    const x = display.startBeat * beatWidth;
    const y = row * rowHeight;
    const w = display.duration * beatWidth;

    const alpha = 0.4 + (note.velocity / 127) * 0.6;
    const noteColor = selected ? selectedColor : clipColor;

    ctx.fillStyle = colorWithAlpha(noteColor, alpha);
    ctx.beginPath();
    ctx.roundRect(x + NOTE_INSET_X, y + 1, getPaintedNoteWidth(w), rowHeight - 2, 2);
    ctx.fill();

    if (selected) {
        ctx.strokeStyle = colorWithAlpha(selectedColor, 0.7);
        ctx.lineWidth = 1;
        ctx.stroke();
    }

    const velH = Math.max(1, (note.velocity / 127) * (rowHeight - 4));
    ctx.fillStyle = colorWithAlpha(noteColor, selected ? 0.3 : 0.25);
    ctx.fillRect(x + 2, y + rowHeight - 2 - velH, Math.max(2, w - 4), velH);

    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.fillRect(x + 1, y + 1, 4, rowHeight - 2);
    ctx.fillRect(x + w - 5, y + 1, 4, rowHeight - 2);

    if (w > 20 && rowHeight >= 12) {
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.font = canvasFont({ family: 'sans', sizePx: 9 });
        const noteName = NOTE_NAMES[display.pitch % 12] ?? '';
        ctx.fillText(`${noteName}${Math.floor(display.pitch / 12) - 1}`, x + 6, y + 11);
    }
}

export function drawActiveNotes(input: ActiveNotesInput): void {
    const activeTrack = input.tracks?.find((track) => track.id === input.trackId);
    const activeClip = activeTrack?.clips.find((clip) => clip.id === input.clipId);
    const clipColor = activeClip?.color || activeTrack?.color || 'oklch(0.45 0.06 250)';
    const selectedColor = brightenColor(clipColor, 0.22);

    for (const note of input.notes) {
        const display = resolveNoteDisplay(note, input.dragPreview);
        const row = input.pitchToRow.get(display.pitch) ?? -1;
        if (row === -1) {
            continue;
        }
        if (!isSpanVisible(display.startBeat, display.duration, input.beatWidth, input.view)) {
            continue;
        }
        drawActiveNote({
            ctx: input.ctx,
            note,
            display,
            row,
            beatWidth: input.beatWidth,
            rowHeight: input.rowHeight,
            selected: input.selectedNoteIds.has(note.id),
            clipColor,
            selectedColor,
        });
    }
}
