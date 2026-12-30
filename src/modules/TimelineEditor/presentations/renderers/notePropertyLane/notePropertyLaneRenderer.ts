import { canvasFont, fillTabularText } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { getPaintedNoteLeft, getPaintedNoteWidth } from '../../helpers/pianoRollConstants';
import {
    type LaneNoteEntry,
    type MidiNote,
    type NoteCurvePoint,
    LANE_NUMBERS_MIN_HEIGHT,
    laneYForValue,
} from '../../views/AutomationLane/notePropertyLane/notePropertyLaneModel';
import { type NotePalette, getNotePalette } from '../pianoRoll/notePalette';

import { type LaneCanvasTarget, drawLaneGround, prepareLaneCanvas } from './laneCanvas';

const NUMBER_MIN_BAR_WIDTH = 24;
const NUMBER_GAP = 4;
const CAP_HEIGHT = 2;

type StrokeNoteCurveInput = {
    ctx: CanvasRenderingContext2D;
    x: number;
    endX: number;
    startValue: number;
    curve: readonly NoteCurvePoint[];
    beatWidth: number;
    height: number;
    ink: string;
};

/**
 * Draws a note's recorded curve as a step line across its span: flat from
 * note-on at the bar's value, one vertical step at each point, flat again to
 * the note's end. The line is read-only; the bar below stays the edit target.
 */
const strokeNoteCurve = ({ ctx, x, endX, startValue, curve, beatWidth, height, ink }: StrokeNoteCurveInput): void => {
    let y = laneYForValue(startValue, height);
    ctx.beginPath();
    ctx.moveTo(x, y);
    for (const point of curve) {
        const pointX = x + point.offsetBeats * beatWidth;
        ctx.lineTo(pointX, y);
        y = laneYForValue(point.value, height);
        ctx.lineTo(pointX, y);
    }
    ctx.lineTo(endX, y);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    ctx.stroke();
};

type LaneInks = {
    lane: string;
    number: string;
    selectedNumber: string;
    curve: string;
};

const resolveLaneInks = (): LaneInks => ({
    lane: resolveToken('--color-piano-roll-lane', '#0a0908'),
    number: resolveToken('--color-piano-roll-beat-number', '#88837d'),
    selectedNumber: resolveToken('--color-piano-roll-bar-number', '#f0ece7'),
    curve: resolveToken('--color-piano-roll-ink', '#f0ece7'),
});

type DrawLaneNoteInput = {
    ctx: CanvasRenderingContext2D;
    note: MidiNote;
    height: number;
    beatWidth: number;
    selected: boolean;
    palette: NotePalette;
    inks: LaneInks;
    getValue: (note: MidiNote) => number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
};

const drawLaneNote = ({
    ctx,
    note,
    height,
    beatWidth,
    selected,
    palette,
    inks,
    getValue,
    getCurve,
}: DrawLaneNoteInput): void => {
    const left = getPaintedNoteLeft(note.startBeat, beatWidth);
    const width = getPaintedNoteWidth(note.duration * beatWidth);
    const value = getValue(note);
    const top = laneYForValue(value, height);

    ctx.fillStyle = inks.lane;
    ctx.fillRect(left - 1, top, 1, height - top);
    ctx.fillStyle = selected ? palette.selectedBarBody : palette.barBody;
    ctx.fillRect(left, top, width, height - top);
    ctx.fillStyle = selected ? palette.selectedEdge : palette.barCap;
    ctx.fillRect(left, top, width, CAP_HEIGHT);

    if (height >= LANE_NUMBERS_MIN_HEIGHT && width >= NUMBER_MIN_BAR_WIDTH) {
        ctx.fillStyle = selected ? inks.selectedNumber : inks.number;
        fillTabularText(ctx, String(Math.round(value)), left + width / 2, top - NUMBER_GAP);
    }

    const curve = getCurve?.(note);
    if (curve !== undefined && curve.length > 0) {
        const x = note.startBeat * beatWidth;
        strokeNoteCurve({
            ctx,
            x,
            endX: x + note.duration * beatWidth,
            startValue: value,
            curve,
            beatWidth,
            height,
            ink: inks.curve,
        });
    }
};

export type DrawNotePropertyLaneInput = LaneCanvasTarget & {
    laneNotes: readonly LaneNoteEntry[];
    selectedNoteIds: ReadonlySet<string>;
    beatWidth: number;
    label: string;
    getValue: (note: MidiNote) => number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
    colorForClip: (clipId: string) => string;
};

export const drawNotePropertyLane = ({
    canvas,
    container,
    scrollElement,
    laneNotes,
    selectedNoteIds,
    beatWidth,
    label,
    getValue,
    getCurve,
    colorForClip,
}: DrawNotePropertyLaneInput): void => {
    const surface = prepareLaneCanvas({ canvas, container, scrollElement });
    if (!surface) {
        return;
    }
    const { ctx, height, viewportWidth, scrollPx } = surface;
    drawLaneGround({ ...surface, beatWidth, midY: laneYForValue(64, height) });

    const inks = resolveLaneInks();
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
    ctx.textAlign = 'center';

    if (laneNotes.length === 0) {
        ctx.fillStyle = inks.number;
        ctx.fillText(
            `No notes — add MIDI to edit ${label.toLowerCase()}`,
            scrollPx + viewportWidth / 2,
            height / 2 + 4
        );
        return;
    }

    const palettes = new Map<string, NotePalette>();
    for (const { note, clipId } of laneNotes) {
        const left = getPaintedNoteLeft(note.startBeat, beatWidth);
        // Cull against the drawn slice. A long clip's bars are mostly
        // off-viewport at any useful zoom, and this loop runs on every frame of
        // a scroll.
        if (
            left + getPaintedNoteWidth(note.duration * beatWidth) < scrollPx ||
            left - 1 > scrollPx + viewportWidth
        ) {
            continue;
        }
        const palette = palettes.get(clipId) ?? getNotePalette(colorForClip(clipId));
        palettes.set(clipId, palette);
        drawLaneNote({
            ctx,
            note,
            height,
            beatWidth,
            selected: selectedNoteIds.has(note.id),
            palette,
            inks,
            getValue,
            getCurve,
        });
    }
};

export const hitNoteAtX = (
    laneNotes: readonly LaneNoteEntry[],
    mx: number,
    beatWidth: number
): LaneNoteEntry | null => {
    // Walk in reverse paint order: the render loop above draws `laneNotes` in
    // array order, so the last one painted — the topmost when notes overlap —
    // is the highest index here. Forward iteration returned the first
    // (bottommost) overlap instead of the one the user can see.
    for (let index = laneNotes.length - 1; index >= 0; index--) {
        const entry = laneNotes[index];
        if (entry === undefined) {
            continue;
        }
        const nx = entry.note.startBeat * beatWidth;
        const barW = Math.max(3, entry.note.duration * beatWidth - 2);
        if (mx >= nx + 1 && mx <= nx + 1 + barW) {
            return entry;
        }
    }
    return null;
};
