import { type TabularTextContext, canvasFont, fillTabularText } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { beatToPianoRollX } from '../../helpers/audibleNoteWindow';
import { getPaintedNoteLeft, getPaintedNoteWidth } from '../../helpers/pianoRollConstants';
import {
    type LaneNoteEntry,
    type MidiNote,
    type NoteCurvePoint,
    LANE_NUMBERS_MIN_HEIGHT,
    laneYForValue,
} from '../../views/AutomationLane/notePropertyLane/notePropertyLaneModel';
import { type NotePalette, getNotePalette } from '../pianoRoll/notePalette';

import {
    type BarNeighbours,
    type LaneBar,
    CAP_HEIGHT,
    drawSeparators,
    edgeTopOf,
    findNeighbours,
    findPaintedOnTop,
    inPaintOrder,
    placeNumbers,
} from './barOverlap';
import { type LaneCanvasTarget, drawLaneGround, prepareLaneCanvas } from './laneCanvas';

const DIGITS = '0123456789';
/** The shortest stretch a press finds a note on, however short the note is painted. */
const HIT_MIN_WIDTH = 3.5;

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

type DrawLaneBarInput = {
    ctx: CanvasRenderingContext2D;
    bar: LaneBar;
    height: number;
    inks: LaneInks;
};

const drawBarBody = ({ ctx, bar, height, inks }: DrawLaneBarInput): void => {
    const { left, width, top, selected, palette } = bar;

    ctx.fillStyle = inks.lane;
    ctx.fillRect(left - 1, top, 1, height - top);
    ctx.fillStyle = selected ? palette.selectedBarBody : palette.barBody;
    ctx.fillRect(left, top, width, height - top);
};

const drawBarEdge = ({ ctx, bar, height }: DrawLaneBarInput): void => {
    const { left, width, selected, palette } = bar;

    ctx.fillStyle = selected ? palette.selectedEdge : palette.barCap;
    ctx.fillRect(left, edgeTopOf(bar, height), width, CAP_HEIGHT);
};

/** Measures each glyph once per paint, where tabular drawing would measure them all for every number. */
const cacheMeasures = (ctx: CanvasRenderingContext2D): TabularTextContext => {
    const measured = new Map<string, TextMetrics>();
    return {
        get textAlign() {
            return ctx.textAlign;
        },
        set textAlign(align) {
            ctx.textAlign = align;
        },
        measureText: (text) => {
            const metrics = measured.get(text) ?? ctx.measureText(text);
            measured.set(text, metrics);
            return metrics;
        },
        fillText: (text, x, y) => ctx.fillText(text, x, y),
    };
};

type DrawNumbersInput = {
    ctx: CanvasRenderingContext2D;
    bars: readonly LaneBar[];
    neighbours: BarNeighbours;
    height: number;
    inks: LaneInks;
};

const drawNumbers = ({ ctx, bars, neighbours, height, inks }: DrawNumbersInput): void => {
    const text = cacheMeasures(ctx);
    const digitAdvance = Math.max(...Array.from(DIGITS, (digit) => text.measureText(digit).width));

    for (const { plate, isOverBody, selected, ...number } of placeNumbers({ bars, neighbours, height, digitAdvance })) {
        if (isOverBody) {
            ctx.fillStyle = inks.lane;
            ctx.fillRect(plate.left, plate.top, plate.right - plate.left, plate.bottom - plate.top);
        }
        ctx.fillStyle = selected ? inks.selectedNumber : inks.number;
        fillTabularText(text, number.text, number.x, number.y);
    }
};

type DrawBarCurveInput = DrawLaneBarInput & {
    beatWidth: number;
    originBeat: number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
};

const drawBarCurve = ({ ctx, bar, height, inks, beatWidth, originBeat, getCurve }: DrawBarCurveInput): void => {
    const { note, value } = bar;
    const curve = getCurve?.(note);
    if (curve === undefined || curve.length === 0) {
        return;
    }

    const x = beatToPianoRollX(note.startBeat, beatWidth, originBeat);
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
};

type DrawNotePropertyLaneInput = LaneCanvasTarget & {
    laneNotes: readonly LaneNoteEntry[];
    selectedNoteIds: ReadonlySet<string>;
    beatWidth: number;
    originBeat?: number;
    gridOriginBeat?: number;
    label: string;
    getValue: (note: MidiNote) => number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
    colorForClip: (clipId: string) => string;
};

type CollectBarsInput = Pick<
    DrawNotePropertyLaneInput,
    'laneNotes' | 'selectedNoteIds' | 'beatWidth' | 'getValue' | 'colorForClip'
> & {
    originBeat: number;
    height: number;
    viewportWidth: number;
    scrollPx: number;
};

/** The bars of the drawn slice, in paint order. */
const collectBars = ({
    laneNotes,
    selectedNoteIds,
    beatWidth,
    originBeat,
    getValue,
    colorForClip,
    height,
    viewportWidth,
    scrollPx,
}: CollectBarsInput): LaneBar[] => {
    const palettes = new Map<string, NotePalette>();
    const bars: LaneBar[] = [];
    for (const { note, clipId } of laneNotes) {
        const left = getPaintedNoteLeft(note.startBeat, beatWidth, originBeat);
        const width = getPaintedNoteWidth(note.duration * beatWidth);
        // Cull against the drawn slice. A long clip's bars are mostly
        // off-viewport at any useful zoom, and this loop runs on every frame of
        // a scroll.
        if (left + width < scrollPx || left - 1 > scrollPx + viewportWidth) {
            continue;
        }
        const palette = palettes.get(clipId) ?? getNotePalette(colorForClip(clipId));
        palettes.set(clipId, palette);
        const value = getValue(note);
        const top = laneYForValue(value, height);
        bars.push({ note, left, width, top, value, selected: selectedNoteIds.has(note.id), palette });
    }
    return bars;
};

export const drawNotePropertyLane = ({
    canvas,
    container,
    scrollElement,
    laneNotes,
    selectedNoteIds,
    beatWidth,
    originBeat = 0,
    gridOriginBeat = 0,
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
    drawLaneGround({ ...surface, beatWidth, midY: laneYForValue(64, height), originBeat, gridOriginBeat });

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

    const bars = collectBars({ laneNotes, selectedNoteIds, beatWidth, originBeat, getValue, colorForClip, ...surface });
    const paintOrder = inPaintOrder(bars);
    for (const bar of paintOrder) {
        drawBarBody({ ctx, bar, height, inks });
    }

    // Over every body, in an order that lets nothing cover an edge or a curve: the separators, the
    // edges, the numbers, the curves.
    const neighbours = findNeighbours(bars);
    ctx.fillStyle = inks.lane;
    for (const bar of paintOrder) {
        drawSeparators({ ctx, bar, neighbours: neighbours.get(bar) ?? [], height });
    }
    for (const bar of paintOrder) {
        drawBarEdge({ ctx, bar, height, inks });
    }
    if (height >= LANE_NUMBERS_MIN_HEIGHT) {
        drawNumbers({ ctx, bars, neighbours, height, inks });
    }
    for (const bar of paintOrder) {
        drawBarCurve({ ctx, bar, height, inks, beatWidth, originBeat, getCurve });
    }
};

type HitNoteAtXInput = {
    laneNotes: readonly LaneNoteEntry[];
    mx: number;
    beatWidth: number;
    selectedNoteIds: ReadonlySet<string>;
    originBeat?: number;
};

export const hitNoteAtX = ({
    laneNotes,
    mx,
    beatWidth,
    selectedNoteIds,
    originBeat = 0,
}: HitNoteAtXInput): LaneNoteEntry | null =>
    // Of overlapping notes a press edits the bar painted on top, the one the user can see.
    findPaintedOnTop(
        laneNotes,
        (entry) => selectedNoteIds.has(entry.note.id),
        (entry) => {
            const left = getPaintedNoteLeft(entry.note.startBeat, beatWidth, originBeat);
            const width = Math.max(HIT_MIN_WIDTH, getPaintedNoteWidth(entry.note.duration * beatWidth));
            return mx >= left && mx <= left + width;
        }
    );
