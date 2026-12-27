import { canvasFont, fillTabularText } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { brightenColor, colorWithAlpha } from '../../helpers/oklchColor';
import {
    type LaneNoteEntry,
    type MidiNote,
    type NoteCurvePoint,
    laneYForValue,
} from '../../views/AutomationLane/notePropertyLane/notePropertyLaneModel';

type StrokeNoteCurveInput = {
    ctx: CanvasRenderingContext2D;
    x: number;
    endX: number;
    startValue: number;
    curve: readonly NoteCurvePoint[];
    beatWidth: number;
    height: number;
};

/**
 * Draws a note's recorded curve as a step line across its span: flat from
 * note-on at the bar's value, one vertical step at each point, flat again to
 * the note's end. The line is read-only; the bar below stays the edit target.
 */
const strokeNoteCurve = ({ ctx, x, endX, startValue, curve, beatWidth, height }: StrokeNoteCurveInput): void => {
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
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
    ctx.lineWidth = 1;
    ctx.stroke();
};

type DrawLaneNoteInput = {
    ctx: CanvasRenderingContext2D;
    note: MidiNote;
    clipId: string;
    height: number;
    beatWidth: number;
    selected: boolean;
    getValue: (note: MidiNote) => number;
    getCurve?: (note: MidiNote) => readonly NoteCurvePoint[] | undefined;
    colorForClip: (clipId: string) => string;
};

const drawLaneNote = ({
    ctx,
    note,
    clipId,
    height,
    beatWidth,
    selected,
    getValue,
    getCurve,
    colorForClip,
}: DrawLaneNoteInput): void => {
    const x = note.startBeat * beatWidth;
    const barW = Math.max(3, note.duration * beatWidth - 2);
    const val = getValue(note);
    const barH = (val / 127) * (height - 4);
    const barY = laneYForValue(val, height);

    const clipColor = colorForClip(clipId);
    const noteColor = selected ? brightenColor(clipColor, 0.22) : clipColor;
    const alpha = 0.35 + (val / 127) * 0.55;

    ctx.fillStyle = colorWithAlpha(noteColor, alpha);
    ctx.beginPath();
    ctx.roundRect(x + 1, barY, barW, barH, [2, 2, 0, 0]);
    ctx.fill();

    ctx.strokeStyle = colorWithAlpha(noteColor, selected ? 0.6 : 0.25);
    ctx.lineWidth = 0.5;
    ctx.stroke();

    if (barW > 14) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
        ctx.font = canvasFont({ family: 'sans', sizePx: 7 });
        ctx.textAlign = 'center';
        fillTabularText(ctx, String(val), x + 1 + barW / 2, barY - 2);
    }

    const curve = getCurve?.(note);
    if (curve !== undefined && curve.length > 0) {
        strokeNoteCurve({
            ctx,
            x,
            endX: x + note.duration * beatWidth,
            startValue: val,
            curve,
            beatWidth,
            height,
        });
    }
};

export type DrawNotePropertyLaneInput = {
    canvas: HTMLCanvasElement;
    container: HTMLDivElement;
    scrollElement: HTMLElement | null;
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
    const dpr = window.devicePixelRatio || 1;
    const h = container.getBoundingClientRect().height;
    // Viewport, not content extent. The wrapper around this lane carries the
    // clip's width in CSS and owns the scroll; the backing store only ever
    // covers what is on screen.
    const viewportWidth = scrollElement?.clientWidth ?? 0;
    if (viewportWidth <= 0) {
        // Not laid out yet, or the panel is collapsed to nothing. There is no
        // visible slice to draw, and sizing the backing store off a bogus
        // measurement is how the picture ends up blank.
        return;
    }

    canvas.width = Math.round(viewportWidth * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${viewportWidth}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }

    // Snapped to whole device pixels so the bars do not shimmer a fraction of
    // a pixel while scrolling.
    const scrollDevicePx = Math.max(0, Math.round((scrollElement?.scrollLeft ?? 0) * dpr));
    const scrollPx = scrollDevicePx / dpr;

    // Background first, in canvas-local space.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = resolveToken('--color-bg-overlay', '#151515');
    ctx.fillRect(0, 0, viewportWidth, h);

    if (laneNotes.length === 0) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.font = canvasFont({ family: 'sans', sizePx: 10 });
        ctx.textAlign = 'center';
        ctx.fillText(`No notes — add MIDI to edit ${label.toLowerCase()}`, viewportWidth / 2, h / 2 + 4);
        return;
    }

    // From here the lane draws in content coordinates, the same space the hit
    // test and the ramp handles use.
    ctx.setTransform(dpr, 0, 0, dpr, -scrollDevicePx, 0);

    for (const { note, clipId } of laneNotes) {
        const x = note.startBeat * beatWidth;
        const barW = Math.max(3, note.duration * beatWidth - 2);
        // Cull against the drawn slice. A long clip's bars are mostly
        // off-viewport at any useful zoom, and this loop runs on every frame of
        // a scroll.
        if (x + 1 + barW < scrollPx || x + 1 > scrollPx + viewportWidth) {
            continue;
        }
        drawLaneNote({
            ctx,
            note,
            clipId,
            height: h,
            beatWidth,
            selected: selectedNoteIds.has(note.id),
            getValue,
            getCurve,
            colorForClip,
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
