import { subscribeToFontLoads } from '#/utils/UI/canvasFont';

import { type TimelineRenderer } from '../../models/RendererBackend';
import { type TakeLane } from '../../models/TakeLane';
import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../models/TimelineRenderModel';
import {
    AUTOMATION_SUB_LANE_HEIGHT,
    getAutomationSubLaneTop,
    getRenderedTrackExtent,
    getRenderedTrackTops,
    VARIATION_LANE_HEIGHT,
} from '../../models/TimelineTrackExtent';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { clipColor } from './clipAppearance';
import { drawClip } from './clipDrawing';
import { type ClipRow } from './clipDrawingTypes';
import { clearFittedLabels, fitClipLabel, getClipLabelFont, measureFittedLabel } from './clipLabel';
import { forEachInlineAutomationSegment, inlineAutomationColor } from './inlineAutomationEnvelope';
import { paintPlayhead } from './playheadShape';
import { getTimelineGridLines, gridLineLeft, gridLinePixels } from './timelineGrid';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';
import {
    AUTOMATION_LINE_CSS_PX,
    COMP_REGION_ALPHA,
    EMPTY_TRACK_HINT,
    findEmptyHintTrackId,
    drawOrderClips,
    drawnClipLeft,
    drawnClipRight,
    getRowStacking,
    hasInlineMidiContent,
    inlineMidiUnderTakeLabel,
    TAKE_NAME_INK,
    trackRowGround,
    VARIATION_ROW_GROUND,
    type DeviceView,
    takeBox,
    takeLabelBackingBox,
    takeLabelInkSpan,
    takeLinePixels,
    type TakeNameBox,
    takeNameBox,
    takeNameLayout,
    takeNameShows,
    takeRowHeight,
} from './timelineRows';

/** What every part of one frame draws with. Sizes are CSS px. */
type CanvasFrame = {
    ctx: CanvasRenderingContext2D;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    width: number;
    height: number;
    dpr: number;
};

export function createCanvasRenderer(canvas: HTMLCanvasElement): TimelineRenderer {
    const ctx = canvas.getContext('2d')!;
    let width = canvas.width;
    let height = canvas.height;
    let lastModel: TimelineRenderModel | null = null;

    function render(model: TimelineRenderModel): void {
        lastModel = model;
        const dpr = window.devicePixelRatio || 1;
        ctx.clearRect(0, 0, width * dpr, height * dpr);
        ctx.save();
        ctx.scale(dpr, dpr);

        const palette = readTimelinePalette();
        ctx.fillStyle = palette.lane.css;
        ctx.fillRect(0, 0, width, height);

        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, width, height);
        ctx.clip();
        ctx.translate(0, -model.scrollY);
        const frame: CanvasFrame = { ctx, model, palette, width, height, dpr };
        drawRows(frame);
        drawGrid(frame);
        drawVariationLaneNames(frame);
        // Laid out before the clips, whose content thins behind the take names.
        const takeLanes = layOutTakeLanes(frame);
        drawClips(frame, takeLanes);
        drawInlineAutomation(frame);
        drawTakeLanes(frame, takeLanes);
        ctx.restore();

        drawPlayhead(frame);
        ctx.restore();
    }

    function resize(w: number, h: number): void {
        const dpr = window.devicePixelRatio || 1;
        width = w;
        height = h;
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
    }

    // A face that loads late keeps the font shorthand, so nothing stored under it is stale by key.
    // One may also have loaded while no renderer was listening.
    clearFittedLabels();
    const unsubscribeFontLoads = subscribeToFontLoads(() => {
        clearFittedLabels();
        if (lastModel) {
            render(lastModel);
        }
    });
    const dispose = (): void => unsubscribeFontLoads();

    return { backend: 'canvas2d', render, resize, dispose };
}

/** Whether a content-space span is at least partly in the scrolled viewport. */
function isSpanVisible({ model, height }: CanvasFrame, top: number, spanHeight: number): boolean {
    return top + spanHeight > model.scrollY && top < model.scrollY + height;
}

/** The 1 px line that parts two rows. */
function drawRowLine({ ctx, palette, width }: CanvasFrame, y: number): void {
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.rowLine.css;
    ctx.fillRect(0, y, width, 1);
    ctx.globalAlpha = 1;
}

/** Text of a lane itself: folder, empty-track, variation-lane names. */
function fillLaneText(
    ctx: CanvasRenderingContext2D,
    text: string,
    color: string,
    { x, y, maxWidth }: { x: number; y: number; maxWidth: number }
): void {
    ctx.font = getClipLabelFont();
    const fitted = fitClipLabel(ctx, text, maxWidth);
    if (fitted) {
        ctx.fillStyle = color;
        ctx.fillText(fitted, x, y);
    }
}

/** A track's own row and the variation and automation rows under it, from `top`. */
function drawTrackRows(frame: CanvasFrame, track: TrackRenderModel, top: number): void {
    const { ctx, palette, width } = frame;
    ctx.fillStyle = palette[trackRowGround(track.kind)].css;
    ctx.fillRect(0, top, width, track.height);
    drawRowLine(frame, top + track.height - 1);
    for (const [index] of (track.variationLanes ?? []).entries()) {
        const laneTop = top + track.height + index * VARIATION_LANE_HEIGHT;
        ctx.fillStyle = palette[VARIATION_ROW_GROUND].css;
        ctx.fillRect(0, laneTop, width, VARIATION_LANE_HEIGHT);
        drawRowLine(frame, laneTop + VARIATION_LANE_HEIGHT - 1);
    }

    for (let index = 0; index < (track.automationLanes?.length ?? 0); index++) {
        const laneTop = top + getAutomationSubLaneTop(track.height, track.variationLanes?.length ?? 0, index);
        if (!isSpanVisible(frame, laneTop, AUTOMATION_SUB_LANE_HEIGHT)) {
            continue;
        }
        ctx.fillStyle = palette.lane.css;
        ctx.fillRect(0, laneTop, width, AUTOMATION_SUB_LANE_HEIGHT);
        drawRowLine(frame, laneTop);
    }
}

/** Backgrounds and row lines, under the grid. */
function drawRows(frame: CanvasFrame): void {
    let top = 0;
    for (const track of frame.model.tracks) {
        const extent = getRenderedTrackExtent(track);
        if (isSpanVisible(frame, top, extent)) {
            drawTrackRows(frame, track, top);
        }
        top += extent;
    }
}

/** Variation lane names, over the grid as WebGPU draws them. */
function drawVariationLaneNames(frame: CanvasFrame): void {
    const { ctx, model, palette, width } = frame;
    let top = 0;
    for (const track of model.tracks) {
        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = top + track.height + index * VARIATION_LANE_HEIGHT;
            if (isSpanVisible(frame, laneTop, VARIATION_LANE_HEIGHT)) {
                const at = { x: 4, y: laneTop + 16, maxWidth: width - 8 };
                fillLaneText(ctx, lane.name, palette.textTertiary.css, at);
            }
        }
        top += getRenderedTrackExtent(track);
    }
}

function drawGrid({ ctx, model, palette, width, height, dpr }: CanvasFrame): void {
    const { pixelsPerBeat, viewportStartBeat } = model;
    const lines = getTimelineGridLines(viewportStartBeat, viewportStartBeat + width / pixelsPerBeat, pixelsPerBeat);
    const thickness = gridLinePixels(dpr) / dpr;
    for (const line of lines) {
        const x = gridLineLeft(line.beat, model, dpr) / dpr;
        if (x < 0 || x > width) {
            continue;
        }
        ctx.fillStyle = line.strong ? palette.gridBar.css : palette.gridBeat.css;
        ctx.fillRect(x, model.scrollY, thickness, height);
    }
}

/**
 * The clips of one row. Horizontal viewport cull, mirroring the WebGPU renderer: a clip whose
 * x-range lies entirely left of 0 or right of the canvas width is skipped.
 */
function drawRowClips(frame: CanvasFrame, clips: readonly ClipRenderModel[], row: ClipRow): void {
    const { model, width } = frame;
    const { pixelsPerBeat, viewportStartBeat } = model;
    const stacking = getRowStacking(clips);
    let index = 0;
    for (const clip of clips) {
        const x = (clip.startBeat - viewportStartBeat) * pixelsPerBeat;
        const w = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
        if (x + w >= 0 && x <= width) {
            drawClip(frame, clip, row, stacking?.[index]);
        }
        index += 1;
    }
}

/** The boxes behind the take names of a track's row, or nothing when it names no take. */
function takeNamesOn(takeLanes: readonly LaidTakeLane[], trackId: string): TakeNameBox[] | undefined {
    if (takeLanes.length === 0) {
        return undefined;
    }
    const boxes = takeLanes
        .filter(({ lane }) => lane.trackId === trackId)
        .flatMap(({ takes }) => takes.flatMap(({ name }) => (name ? [name.box] : [])));
    return boxes.length > 0 ? boxes : undefined;
}

function drawClips(frame: CanvasFrame, takeLanes: readonly LaidTakeLane[]): void {
    const { ctx, model, palette, width } = frame;
    const { tracks } = model;
    const yOffsets = getRenderedTrackTops(tracks);
    const hintTrackId = findEmptyHintTrackId(tracks, takeLaneStore.value?.lanes ?? []);

    for (const track of tracks) {
        // A folder row too: a clip that exists is drawn wherever it lies.
        const y = yOffsets[track.index]!;
        const h = track.height;

        if (isSpanVisible(frame, y, h)) {
            if (track.id === hintTrackId) {
                const at = { x: 8, y: y + h / 2 + 4, maxWidth: width - 16 };
                fillLaneText(ctx, EMPTY_TRACK_HINT, palette.textTertiary.css, at);
            }
            const row = {
                trackY: y,
                trackHeight: h,
                trackMuted: track.muted,
                ground: trackRowGround(track.kind),
                takeNames: takeNamesOn(takeLanes, track.id),
            };
            drawRowClips(frame, drawOrderClips(track), row);
        }

        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = y + h + index * VARIATION_LANE_HEIGHT;
            if (isSpanVisible(frame, laneTop, VARIATION_LANE_HEIGHT)) {
                const row = {
                    trackY: laneTop,
                    trackHeight: VARIATION_LANE_HEIGHT,
                    trackMuted: track.muted,
                    ground: VARIATION_ROW_GROUND,
                };
                drawRowClips(frame, lane.clips, row);
            }
        }
    }
}

function drawInlineAutomation(frame: CanvasFrame): void {
    const { ctx, model, palette, width } = frame;
    let trackTop = 0;
    for (const track of model.tracks) {
        const variationCount = track.variationLanes?.length ?? 0;
        for (const [laneIndex, lane] of (track.automationLanes ?? []).entries()) {
            const top = trackTop + getAutomationSubLaneTop(track.height, variationCount, laneIndex);
            if (!isSpanVisible(frame, top, AUTOMATION_SUB_LANE_HEIGHT)) {
                continue;
            }
            ctx.strokeStyle = inlineAutomationColor(lane, palette);
            ctx.lineWidth = AUTOMATION_LINE_CSS_PX;
            ctx.beginPath();
            forEachInlineAutomationSegment(lane, model, { width }, (from, to) => {
                ctx.moveTo(from.x, top + from.y);
                ctx.lineTo(to.x, top + to.y);
            });
            ctx.stroke();
        }
        trackTop += getRenderedTrackExtent(track);
    }
}

/** One line in screen space. */
function drawPlayhead({ ctx, model, palette, height, dpr }: CanvasFrame): void {
    const { playheadPosition, viewportStartBeat, pixelsPerBeat } = model;
    const left = Math.round((playheadPosition - viewportStartBeat) * pixelsPerBeat * dpr);
    const colours = { line: palette.playhead.css, glow: palette.playheadGlow.css };
    paintPlayhead(ctx, colours, { left, height, dpr });
}

/** A take's name, fitted, with where it is written and the box behind it. */
type LaidTakeName = { text: string; x: number; y: number; box: TakeNameBox };
type LaidTake = {
    take: TakeLane['takes'][number];
    clipStacks: readonly (readonly string[])[];
    screenBox: TakeNameBox;
    x: number;
    y: number;
    w: number;
    h: number;
    /** The height of the strip under the box, 0 where there is none. */
    stripH: number;
    name: LaidTakeName | null;
};
type LaidTakeLane = { lane: TakeLane; trackColor: string; trackY: number; trackHeight: number; takes: LaidTake[] };

function layOutTakeName(
    { ctx }: CanvasFrame,
    take: TakeLane['takes'][number],
    box: TakeNameBox,
    view: DeviceView
): LaidTakeName | null {
    const { visible, xCssPx, baselineYCssPx, maxWidthCssPx } = takeNameLayout(take, box, view);
    if (!visible) {
        return null;
    }
    ctx.font = getClipLabelFont();
    const fitted = fitClipLabel(ctx, take.name, maxWidthCssPx);
    if (!fitted) {
        return null;
    }
    const nameEnd = xCssPx + measureFittedLabel(ctx, fitted);
    return { text: fitted, x: xCssPx, y: baselineYCssPx, box: takeNameBox(box, view.dpr, nameEnd, 1) };
}

type TakeRow = Pick<LaidTakeLane, 'trackColor' | 'trackY' | 'trackHeight'> & { clips: readonly ClipRenderModel[] };

/** Where one clip of a row is drawn across, in device px, in the row's draw order. */
type DrawnClipSpan = { color: string; left: number; right: number };

function drawnClipSpans(clips: readonly ClipRenderModel[], view: DeviceView): DrawnClipSpan[] {
    const stacking = getRowStacking(clips);
    return clips.map((clip, index) => ({
        color: clipColor(clip, ''),
        left: drawnClipLeft(clip.startBeat, view),
        right: drawnClipRight(clip, view, stacking?.[index]?.endCovered ?? false),
    }));
}

/** The distinct ordered stacks of clip colours drawn under a take's box, in draw order. */
function clipStacksUnder(spans: readonly DrawnClipSpan[], left: number, right: number): string[][] {
    const edges = new Set<number>([left, right]);
    for (const span of spans) {
        if (span.right <= left || span.left >= right) {
            continue;
        }
        edges.add(Math.max(left, span.left));
        edges.add(Math.min(right, span.right));
    }
    const ordered = Array.from(edges).sort((one, other) => one - other);
    const stacks: string[][] = [];
    const seen = new Set<string>();
    for (let index = 0; index < ordered.length - 1; index++) {
        const from = ordered[index];
        const to = ordered[index + 1];
        if (from === undefined || to === undefined || to <= from) {
            continue;
        }
        const middle = (from + to) / 2;
        const stack = spans.filter((span) => span.left <= middle && middle < span.right).map(({ color }) => color);
        if (stack.length === 0) {
            continue;
        }
        const key = stack.join('\u0000');
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        stacks.push(stack);
    }
    return stacks;
}

function layOutTakeLane(frame: CanvasFrame, lane: TakeLane, row: TakeRow): LaidTakeLane {
    const { model, dpr } = frame;
    const { trackY, trackHeight } = row;
    const rowHeight = takeRowHeight(trackHeight, lane.takes.length);
    const view = { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr };
    // Placed on the device pixels of the scrolled screen, as WebGPU places it, then put back into
    // the content space the context is translated from.
    const scrolled = model.scrollY * dpr;
    const bounds = { laneBottom: (trackY + trackHeight) * dpr - scrolled, rowHeight };
    const named = takeNameShows(rowHeight);
    const spans = drawnClipSpans(row.clips, view);
    const takes = lane.takes.map((take, index) => {
        const box = takeBox(take, view, bounds, index);
        const screenBox: TakeNameBox = { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
        const clipStacks = clipStacksUnder(spans, box.left, box.right);
        box.top += scrolled;
        box.bottom += scrolled;
        box.stripBottom += scrolled;
        const x = box.left / dpr;
        const y = box.top / dpr;
        const w = box.right / dpr - x;
        const h = box.bottom / dpr - y;
        const stripH = (box.stripBottom - box.bottom) / dpr;
        const name = named ? layOutTakeName(frame, take, box, view) : null;
        return { take, clipStacks, screenBox, x, y, w, h, stripH, name };
    });
    return { lane, trackColor: row.trackColor, trackY, trackHeight, takes };
}

/** The take lanes whose track row is in view, their takes and names placed. */
function layOutTakeLanes(frame: CanvasFrame): LaidTakeLane[] {
    const takeState = takeLaneStore.value;
    if (!takeState || takeState.lanes.length === 0) {
        return [];
    }

    const { tracks } = frame.model;
    const yOffsets = getRenderedTrackTops(tracks);

    return takeState.lanes.flatMap((lane) => {
        const trackIndex = tracks.findIndex((track) => track.id === lane.trackId);
        const track = tracks[trackIndex];
        const trackY = yOffsets[trackIndex];
        if (!track || trackY === undefined || !isSpanVisible(frame, trackY, track.height)) {
            return [];
        }
        return [
            layOutTakeLane(frame, lane, {
                trackColor: track.color,
                trackY,
                trackHeight: track.height,
                clips: drawOrderClips(track),
            }),
        ];
    });
}

/** One track's takes, the comp regions tinted over them, and then their names. */
function drawTakeLane(frame: CanvasFrame, { lane, trackColor, trackY, trackHeight, takes }: LaidTakeLane): void {
    const { ctx, model, palette, dpr } = frame;
    const { pixelsPerBeat, viewportStartBeat } = model;

    for (const { take, clipStacks, x, y, w, h, stripH } of takes) {
        const ink = palette.takeInk(trackColor, clipStacks, take.selected);

        ctx.globalAlpha = ink.fillAlpha;
        ctx.fillStyle = ink.fill.css;
        ctx.fillRect(x, y, w, h);
        if (stripH > 0) {
            // Veiled as a take that is not chosen, whichever take stands over it.
            const veil = palette.takeInk(trackColor, clipStacks, false);
            ctx.globalAlpha = veil.fillAlpha;
            ctx.fillStyle = veil.fill.css;
            ctx.fillRect(x, y + h, w, stripH);
        }
        ctx.globalAlpha = 1;
        ctx.strokeStyle = ink.line.css;
        // A stroke centres on its path, so this one is inset to lie inside the box, as WebGPU draws it.
        // A take no wider than its line, as one being recorded is, is one line from its start.
        const line = Math.min(takeLinePixels(take.selected, dpr) / dpr, w, h);
        ctx.lineWidth = line;
        ctx.strokeRect(x + line / 2, y + line / 2, Math.max(0, w - line), h - line);
    }

    for (const region of lane.activeCompRegions) {
        const x = (region.startBeat - viewportStartBeat) * pixelsPerBeat;
        const w = (region.endBeat - region.startBeat) * pixelsPerBeat;
        ctx.globalAlpha = COMP_REGION_ALPHA;
        ctx.fillStyle = palette.comp.css;
        ctx.fillRect(x, trackY, w, trackHeight);
        ctx.globalAlpha = 1;
    }

    // After the tint, so no comp region covers a name.
    const track = model.tracks.find((candidate) => candidate.id === lane.trackId && hasInlineMidiContent(candidate));
    const view = { viewportStartBeat, pixelsPerBeat, dpr };
    const trackTop = (trackY - model.scrollY) * dpr;
    ctx.font = getClipLabelFont();
    for (const { take, screenBox, name } of takes) {
        if (!name) {
            continue;
        }
        if (track) {
            const line = Math.min(takeLinePixels(take.selected, dpr), screenBox.bottom - screenBox.top);
            const labelX = takeLabelInkSpan(name.x, ctx.measureText(name.text), dpr);
            const backing = takeLabelBackingBox(screenBox, line, labelX, dpr);
            if (backing && inlineMidiUnderTakeLabel(track, backing, trackTop, view)) {
                ctx.fillStyle = palette[trackRowGround(track.kind)].css;
                ctx.fillRect(
                    backing.left / dpr,
                    backing.top / dpr + model.scrollY,
                    (backing.right - backing.left) / dpr,
                    (backing.bottom - backing.top) / dpr
                );
            }
        }
        ctx.fillStyle = palette[TAKE_NAME_INK].css;
        ctx.fillText(name.text, name.x, name.y);
    }
}

function drawTakeLanes(frame: CanvasFrame, takeLanes: readonly LaidTakeLane[]): void {
    for (const takeLane of takeLanes) {
        drawTakeLane(frame, takeLane);
    }
}
