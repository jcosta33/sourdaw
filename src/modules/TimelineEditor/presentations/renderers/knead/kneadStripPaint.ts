import { type NoteBlob } from '#/modules/Knead/stores';
import { canvasFont } from '#/utils/UI/canvasFont';

import { type KneadBeatCell } from '../../views/ClipView/knead/kneadBeatAxis';
import {
    KNEAD_STRIP_HEIGHT,
    type KneadNoteBox,
    formatKneadCents,
    getKneadNoteBox,
    isMovedKneadBlob,
    sungCentsOf,
} from '../../views/ClipView/knead/kneadEditorModel';
import { BEATS_PER_BAR, resolveTimeLineWidth, toDevicePixel } from '../pianoRoll/gridRenderer';

import { KNEAD_OUT_OF_TUNE_CENTS, type KneadNotePaint, kneadOffCents } from './kneadNotePaint';

/** The strip ends at this many cents; what is further off fills it. */
const STRIP_REACH_CENTS = 60;
const STRIP_MARGIN = 3;
const NUMBER_GAP = 2;
/** The ground under a number: as wide as the text and this much more each side, which the gap leaves free. */
const NUMBER_PAD = NUMBER_GAP;
const NUMBER_GROUND_HEIGHT = 12;
/** Clear of the zero line, so that a bar still shows where it leaves it. */
const NUMBER_GROUND_OFFSET = 3;

type StripPaint = KneadNotePaint & {
    beatCells: readonly KneadBeatCell[];
    devicePixelRatio: number;
};

type StripLayout = { top: number; zero: number; pixelsPerCent: number };

/** Where the last number on each side of the zero line ended. */
type NumberEnds = { above: number; below: number };

function resolveLayout(height: number): StripLayout {
    const top = height - KNEAD_STRIP_HEIGHT;
    return {
        top,
        zero: Math.round(top + KNEAD_STRIP_HEIGHT / 2),
        pixelsPerCent: (KNEAD_STRIP_HEIGHT / 2 - STRIP_MARGIN) / STRIP_REACH_CENTS,
    };
}

type StripSurface = Pick<KneadNotePaint, 'ctx' | 'view' | 'palette'>;

function fillStripLane({ ctx, view, palette }: StripSurface, layout: StripLayout): void {
    ctx.fillStyle = palette.tokens.lane;
    ctx.fillRect(0, layout.top, view.width, KNEAD_STRIP_HEIGHT);
}

function drawStripGap({ ctx, view, palette }: StripSurface, layout: StripLayout): void {
    ctx.fillStyle = palette.tokens.gap;
    ctx.fillRect(0, layout.top, view.width, 1);
}

/** The strip with nothing to report on it. */
export function drawKneadStripGround(surface: StripSurface): void {
    const layout = resolveLayout(surface.view.height);
    fillStripLane(surface, layout);
    drawStripGap(surface, layout);
}

function drawStripGrid(paint: StripPaint, layout: StripLayout): void {
    const { ctx, view, palette, beatCells, devicePixelRatio } = paint;
    fillStripLane(paint, layout);
    const lineWidth = resolveTimeLineWidth(devicePixelRatio);
    for (const cell of beatCells) {
        if (!cell.hasBeatLine) {
            continue;
        }
        ctx.fillStyle = cell.beat % BEATS_PER_BAR === 0 ? palette.tokens.lineBar : palette.tokens.lineBeat;
        ctx.fillRect(toDevicePixel(cell.fromX, devicePixelRatio), layout.top, lineWidth, KNEAD_STRIP_HEIGHT);
    }
    ctx.fillStyle = palette.tokens.lineBar;
    ctx.fillRect(0, layout.zero, view.width, 1);
}

type StripNumber = { off: number; middle: number };

/**
 * Numbers are placed along the whole clip, so which ones make way does not change with the scroll; only those on
 * the display are painted.
 */
function drawNumber(paint: StripPaint, layout: StripLayout, { off, middle }: StripNumber, ends: NumberEnds): void {
    const { ctx, view, palette } = paint;
    const text = formatKneadCents(off);
    const half = ctx.measureText(text).width / 2;
    // The number stands on the other side of the zero line from its bar.
    let side: keyof NumberEnds = 'below';
    let baseline = layout.zero + 13;
    let groundTop = layout.zero + NUMBER_GROUND_OFFSET;
    if (off < 0) {
        side = 'above';
        baseline = layout.zero - 5;
        groundTop = layout.zero - NUMBER_GROUND_OFFSET - NUMBER_GROUND_HEIGHT;
    }
    if (middle - half < ends[side] + NUMBER_GAP) {
        return;
    }
    ends[side] = middle + half;
    if (middle + half < 0 || middle - half > view.width) {
        return;
    }
    // A number is often wider than its note, and would otherwise lie on the bar of the note beside it.
    ctx.fillStyle = palette.tokens.lane;
    ctx.fillRect(middle - half - NUMBER_PAD, groundTop, 2 * (half + NUMBER_PAD), NUMBER_GROUND_HEIGHT);
    ctx.fillStyle = palette.tokens.ink;
    ctx.fillText(text, middle, baseline);
}

/** The dashed outline of where the voice sat, measured from the note's target now. */
function drawSungBar(paint: StripPaint, layout: StripLayout, box: KneadNoteBox, sungOff: number): void {
    const { ctx, palette } = paint;
    const reach = Math.min(Math.abs(sungOff), STRIP_REACH_CENTS) * layout.pixelsPerCent;
    let top = layout.zero - reach;
    if (sungOff < 0) {
        top = layout.zero;
    }
    ctx.strokeStyle = palette.softOnLane;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 2]);
    ctx.strokeRect(box.x + 0.5, top + 0.5, box.width - 1, reach);
    ctx.setLineDash([]);
}

type StripNote = { blob: NoteBlob; box: KneadNoteBox; off: number };

/** The notes the clip's window holds, in the order they are sung. */
function readStripNotes({ view, scale }: StripPaint, blobs: readonly NoteBlob[]): StripNote[] {
    const notes: StripNote[] = [];
    for (const blob of blobs.toSorted((left, right) => left.startTime - right.startTime)) {
        const box = getKneadNoteBox(blob, blob.pitchCenterCents, view);
        if (box) {
            notes.push({ blob, box, off: kneadOffCents(blob.pitchCenterCents, scale) });
        }
    }
    return notes;
}

const isOutOfTune = (off: number): boolean => Math.abs(off) >= KNEAD_OUT_OF_TUNE_CENTS;

function drawBar(paint: StripPaint, layout: StripLayout, { blob, box, off }: StripNote): void {
    const { ctx, view, palette } = paint;
    if (box.x + box.width < 0 || box.x > view.width) {
        return;
    }
    if (isMovedKneadBlob(blob)) {
        const target = blob.pitchCenterCents - off;
        drawSungBar(paint, layout, box, sungCentsOf(blob) - target);
    }

    // A sharp note's bar rises from the zero line and a flat one's hangs under it.
    const barHeight = Math.max(1, Math.min(Math.abs(off), STRIP_REACH_CENTS) * layout.pixelsPerCent);
    let barTop = layout.zero - barHeight;
    if (off < 0) {
        barTop = layout.zero + 1;
    }
    ctx.fillStyle = isOutOfTune(off) ? palette.line : palette.softOnLane;
    ctx.fillRect(box.x, barTop, box.width, barHeight);
}

export function drawKneadStrip(paint: StripPaint, blobs: readonly NoteBlob[]): void {
    const { ctx, view } = paint;
    const layout = resolveLayout(view.height);
    drawStripGrid(paint, layout);

    const notes = readStripNotes(paint, blobs);
    for (const note of notes) {
        drawBar(paint, layout, note);
    }

    // Numbers go on after every bar, so the bar of the note that follows a short one covers none.
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });
    ctx.textAlign = 'center';
    const ends: NumberEnds = { above: -Infinity, below: -Infinity };
    for (const { box, off } of notes) {
        if (isOutOfTune(off)) {
            drawNumber(paint, layout, { off, middle: box.x + box.width / 2 }, ends);
        }
    }

    drawStripGap(paint, layout);
}
