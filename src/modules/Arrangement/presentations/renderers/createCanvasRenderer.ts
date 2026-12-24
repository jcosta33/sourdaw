import { type TimelineRenderer } from '../../models/RendererBackend';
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
import { type TakeLane } from '../../models/TakeLane';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { drawClip } from './clipDrawing';
import { type ClipRow } from './clipDrawingTypes';
import { CLIP_LABEL_FONT, fitClipLabel } from './clipLabel';
import { forEachInlineAutomationSegment, inlineAutomationColor } from './inlineAutomationEnvelope';
import { getPlayheadShape } from './playheadShape';
import { getTimelineGridLines, gridLineLeft, gridLinePixels } from './timelineGrid';
import {
    AUTOMATION_LINE_CSS_PX,
    COMP_REGION_ALPHA,
    EMPTY_TRACK_HINT,
    findEmptyHintTrackId,
    drawOrderClips,
    getRowStacking,
    TAKE_FILL_ALPHA,
    TAKE_LINE,
    TAKE_NAME_INK,
    trackRowGround,
    VARIATION_ROW_GROUND,
    takeBox,
    takeLinePixels,
    takeNameShows,
    takeRowHeight,
} from './timelineRows';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';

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

    function render(model: TimelineRenderModel): void {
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
        drawClips(frame);
        drawInlineAutomation(frame);
        drawTakeLanes(frame);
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

    const dispose = (): void => {};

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
    ctx.font = CLIP_LABEL_FONT;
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
    clips.forEach((clip, index) => {
        const x = (clip.startBeat - viewportStartBeat) * pixelsPerBeat;
        const w = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
        if (x + w >= 0 && x <= width) {
            drawClip(frame, clip, row, stacking?.[index]);
        }
    });
}

function drawClips(frame: CanvasFrame): void {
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
            const row = { trackY: y, trackHeight: h, trackMuted: track.muted, ground: trackRowGround(track.kind) };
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

/** One line in screen space. The ruler above draws the head. */
function drawPlayhead({ ctx, model, palette, height, dpr }: CanvasFrame): void {
    const { playheadPosition, viewportStartBeat, pixelsPerBeat } = model;
    // Whole device pixels, so the line and each column of its glow stay sharp.
    const left = Math.round((playheadPosition - viewportStartBeat) * pixelsPerBeat * dpr);
    const { thickness, glow } = getPlayheadShape(dpr);

    ctx.fillStyle = palette.playheadGlow.css;
    for (let index = 0; index < glow.length; index++) {
        ctx.globalAlpha = glow[index]!;
        ctx.fillRect((left - index - 1) / dpr, 0, 1 / dpr, height);
        ctx.fillRect((left + thickness + index) / dpr, 0, 1 / dpr, height);
    }
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.playhead.css;
    ctx.fillRect(left / dpr, 0, thickness / dpr, height);
}

/** One track's takes, the comp regions tinted over them, and then their names. */
function drawTakeLane(
    frame: CanvasFrame,
    lane: TakeLane,
    { trackY, trackHeight }: Pick<ClipRow, 'trackY' | 'trackHeight'>
): void {
    const { ctx, model, palette, dpr } = frame;
    const { pixelsPerBeat, viewportStartBeat } = model;
    const rowHeight = takeRowHeight(trackHeight, lane.takes.length);
    const view = { viewportStartBeat, pixelsPerBeat, dpr };
    const bounds = { laneBottom: (trackY + trackHeight) * dpr, rowHeight };
    const boxes = lane.takes.map((take, index) => {
        const box = takeBox(take, view, bounds, index);
        const x = box.left / dpr;
        const y = box.top / dpr;
        return { take, x, y, w: box.right / dpr - x, h: box.bottom / dpr - y };
    });

    for (const { take, x, y, w, h } of boxes) {
        const state = take.selected ? 'selected' : 'unselected';

        ctx.globalAlpha = TAKE_FILL_ALPHA[state];
        ctx.fillStyle = palette.textPrimary.css;
        ctx.fillRect(x, y, w, h);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = palette[TAKE_LINE[state].ink].css;
        // A stroke centres on its path, so this one is inset to lie inside the box, as WebGPU draws it.
        // A take being recorded has no width yet, and Canvas ignores a line width of zero.
        const line = Math.min(takeLinePixels(take.selected, dpr) / dpr, w || 1, h);
        const side = Math.min(line, w) / 2;
        ctx.lineWidth = line;
        ctx.strokeRect(x + side, y + line / 2, w - side * 2, h - line);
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
    if (takeNameShows(rowHeight)) {
        for (const { take, x, y, w } of boxes) {
            fillLaneText(ctx, take.name, palette[TAKE_NAME_INK].css, { x: x + 2, y: y + 12, maxWidth: w - 4 });
        }
    }
}

function drawTakeLanes(frame: CanvasFrame): void {
    const takeState = takeLaneStore.value;
    if (!takeState || takeState.lanes.length === 0) {
        return;
    }

    const { tracks } = frame.model;
    const yOffsets = getRenderedTrackTops(tracks);

    for (const lane of takeState.lanes) {
        const trackIndex = tracks.findIndex((time) => time.id === lane.trackId);
        const track = tracks[trackIndex];
        const trackY = yOffsets[trackIndex];
        if (!track || trackY === undefined) {
            continue;
        }
        if (isSpanVisible(frame, trackY, track.height)) {
            drawTakeLane(frame, lane, { trackY, trackHeight: track.height });
        }
    }
}
