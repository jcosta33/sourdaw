import { type TimelineRenderer } from '../../models/RendererBackend';
import { type TimelineRenderModel } from '../../models/TimelineRenderModel';
import {
    AUTOMATION_SUB_LANE_HEIGHT,
    getAutomationSubLaneTop,
    getRenderedTrackExtent,
    getRenderedTrackTops,
    VARIATION_LANE_HEIGHT,
} from '../../models/TimelineTrackExtent';
import { type Take } from '../../models/TakeLane';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { drawClip } from './clipDrawing';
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
    takeBox,
    takeLinePixels,
    takeNameShows,
    takeRowHeight,
} from './timelineRows';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';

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
        drawRows(ctx, model, palette, width, height, dpr);
        drawGrid(ctx, model, palette, width, height, dpr);
        drawVariationLaneNames(ctx, model, palette, width, height);
        drawClips(ctx, model, palette, width, height);
        drawInlineAutomation(ctx, model, palette, width, height);
        drawTakeLanes(ctx, model, palette, height, dpr);
        ctx.restore();

        drawPlayhead(ctx, model, palette, height, dpr);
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
function isSpanVisible(model: TimelineRenderModel, viewportHeight: number, top: number, spanHeight: number): boolean {
    return top + spanHeight > model.scrollY && top < model.scrollY + viewportHeight;
}

function fillWithAlpha(
    ctx: CanvasRenderingContext2D,
    color: string,
    alpha: number,
    x: number,
    y: number,
    w: number,
    h: number
): void {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;
}

/** Text of a lane itself: folder, empty-track, variation-lane names. */
function fillLaneText(
    ctx: CanvasRenderingContext2D,
    text: string,
    color: string,
    x: number,
    y: number,
    maxWidth: number
): void {
    ctx.font = CLIP_LABEL_FONT;
    const fitted = fitClipLabel(ctx, text, maxWidth);
    if (fitted) {
        ctx.fillStyle = color;
        ctx.fillText(fitted, x, y);
    }
}

/** Backgrounds and row lines, under the grid. */
function drawRows(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    width: number,
    viewportHeight: number,
    dpr: number
): void {
    let top = 0;
    for (const track of model.tracks) {
        const extent = getRenderedTrackExtent(track);
        if (!isSpanVisible(model, viewportHeight, top, extent)) {
            top += extent;
            continue;
        }
        const isFolder = track.kind === 'folder';

        ctx.fillStyle = isFolder ? palette.folderLane.css : palette.lane.css;
        ctx.fillRect(0, top, width, track.height);
        fillWithAlpha(ctx, palette.rowLine.css, 1, 0, top + track.height - 1, width, 1);
        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = top + track.height + index * VARIATION_LANE_HEIGHT;
            ctx.fillStyle = palette.folderRow.css;
            ctx.fillRect(0, laneTop, width, VARIATION_LANE_HEIGHT);
            fillWithAlpha(ctx, palette.rowLine.css, 1, 0, laneTop + VARIATION_LANE_HEIGHT - 1, width, 1);
        }

        for (let index = 0; index < (track.automationLanes?.length ?? 0); index++) {
            const laneTop = top + getAutomationSubLaneTop(track.height, track.variationLanes?.length ?? 0, index);
            if (!isSpanVisible(model, viewportHeight, laneTop, AUTOMATION_SUB_LANE_HEIGHT)) {
                continue;
            }
            ctx.fillStyle = palette.lane.css;
            ctx.fillRect(0, laneTop, width, AUTOMATION_SUB_LANE_HEIGHT);
            fillWithAlpha(ctx, palette.rowLine.css, 1, 0, laneTop, width, 1);
        }
        top += extent;
    }
}

/** Variation lane names, over the grid as WebGPU draws them. */
function drawVariationLaneNames(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    width: number,
    viewportHeight: number
): void {
    let top = 0;
    for (const track of model.tracks) {
        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = top + track.height + index * VARIATION_LANE_HEIGHT;
            if (isSpanVisible(model, viewportHeight, laneTop, VARIATION_LANE_HEIGHT)) {
                fillLaneText(ctx, lane.name, palette.textTertiary.css, 4, laneTop + 16, width - 8);
            }
        }
        top += getRenderedTrackExtent(track);
    }
}

function drawGrid(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    width: number,
    viewportHeight: number,
    dpr: number
): void {
    const { pixelsPerBeat, viewportStartBeat } = model;
    const lines = getTimelineGridLines(viewportStartBeat, viewportStartBeat + width / pixelsPerBeat, pixelsPerBeat);
    const thickness = gridLinePixels(dpr) / dpr;
    for (const line of lines) {
        const x = gridLineLeft(line.beat, model, dpr) / dpr;
        if (x < 0 || x > width) {
            continue;
        }
        ctx.fillStyle = line.strong ? palette.gridBar.css : palette.gridBeat.css;
        ctx.fillRect(x, model.scrollY, thickness, viewportHeight);
    }
}

function drawClips(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    width: number,
    viewportHeight: number
): void {
    const { tracks, pixelsPerBeat, viewportStartBeat } = model;
    const yOffsets = getRenderedTrackTops(tracks);
    const hintTrackId = findEmptyHintTrackId(tracks, takeLaneStore.value?.lanes ?? []);

    // Horizontal viewport cull — mirrors the WebGPU renderer. Skip any clip whose
    // x-range lies entirely left of 0 or right of the canvas width.
    const isClipVisible = (clip: { startBeat: number; endBeat: number }): boolean => {
        const x = (clip.startBeat - viewportStartBeat) * pixelsPerBeat;
        const w = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
        return x + w >= 0 && x <= width;
    };

    for (const track of tracks) {
        // A folder row too: a clip that exists is drawn wherever it lies.
        const y = yOffsets[track.index]!;
        const h = track.height;

        if (isSpanVisible(model, viewportHeight, y, h)) {
            if (track.id === hintTrackId) {
                fillLaneText(ctx, EMPTY_TRACK_HINT, palette.textTertiary.css, 8, y + h / 2 + 4, width - 16);
            }
            const clips = drawOrderClips(track);
            const stacking = getRowStacking(clips);
            for (let index = 0; index < clips.length; index++) {
                const clip = clips[index]!;
                if (isClipVisible(clip)) {
                    drawClip(ctx, clip, model, y, h, track.muted, undefined, stacking?.[index]);
                }
            }
        }

        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = y + h + index * VARIATION_LANE_HEIGHT;
            if (!isSpanVisible(model, viewportHeight, laneTop, VARIATION_LANE_HEIGHT)) {
                continue;
            }
            const stacking = getRowStacking(lane.clips);
            for (let index = 0; index < lane.clips.length; index++) {
                const clip = lane.clips[index]!;
                if (isClipVisible(clip)) {
                    drawClip(
                        ctx,
                        clip,
                        model,
                        laneTop,
                        VARIATION_LANE_HEIGHT,
                        track.muted,
                        undefined,
                        stacking?.[index]
                    );
                }
            }
        }
    }
}

function drawInlineAutomation(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    width: number,
    viewportHeight: number
): void {
    let trackTop = 0;
    for (const track of model.tracks) {
        const variationCount = track.variationLanes?.length ?? 0;
        for (const [laneIndex, lane] of (track.automationLanes ?? []).entries()) {
            const top = trackTop + getAutomationSubLaneTop(track.height, variationCount, laneIndex);
            if (!isSpanVisible(model, viewportHeight, top, AUTOMATION_SUB_LANE_HEIGHT)) {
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
function drawPlayhead(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    height: number,
    dpr: number
): void {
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

function drawTakeLanes(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    viewportHeight: number,
    dpr: number
): void {
    const takeState = takeLaneStore.value;
    if (!takeState || takeState.lanes.length === 0) {
        return;
    }

    const { pixelsPerBeat, viewportStartBeat, tracks } = model;
    const yOffsets = getRenderedTrackTops(tracks);

    for (const lane of takeState.lanes) {
        const trackIndex = tracks.findIndex((time) => time.id === lane.trackId);
        if (trackIndex < 0) {
            continue;
        }

        const trackY = yOffsets[trackIndex]!;
        const h = tracks[trackIndex]!.height;
        if (!isSpanVisible(model, viewportHeight, trackY, h)) {
            continue;
        }

        const rowHeight = takeRowHeight(h, lane.takes.length);
        const boxOf = (take: Take, index: number) => {
            const view = { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr };
            const box = takeBox(take, view, { laneBottom: (trackY + h) * dpr, rowHeight }, index);
            const x = box.left / dpr;
            const y = box.top / dpr;
            return { x, y, w: box.right / dpr - x, h: box.bottom / dpr - y };
        };
        for (let index = 0; index < lane.takes.length; index++) {
            const take = lane.takes[index]!;
            const { x, y, w, h: boxHeight } = boxOf(take, index);

            const state = take.selected ? 'selected' : 'unselected';

            fillWithAlpha(ctx, palette.textPrimary.css, TAKE_FILL_ALPHA[state], x, y, w, boxHeight);
            ctx.strokeStyle = palette[TAKE_LINE[state].ink].css;
            // A stroke centres on its path, so this one is inset to lie inside the box, as WebGPU draws it.
            // A take being recorded has no width yet, and Canvas ignores a line width of zero.
            const line = Math.min(takeLinePixels(take.selected, dpr) / dpr, w || 1, boxHeight);
            const side = Math.min(line, w) / 2;
            ctx.lineWidth = line;
            ctx.strokeRect(x + side, y + line / 2, w - side * 2, boxHeight - line);
        }

        for (const region of lane.activeCompRegions) {
            const x = (region.startBeat - viewportStartBeat) * pixelsPerBeat;
            const w = (region.endBeat - region.startBeat) * pixelsPerBeat;
            fillWithAlpha(ctx, palette.comp.css, COMP_REGION_ALPHA, x, trackY, w, h);
        }

        // After the tint, so no comp region covers a name.
        if (takeNameShows(rowHeight)) {
            for (const [index, take] of lane.takes.entries()) {
                const { x, y, w } = boxOf(take, index);
                fillLaneText(ctx, take.name, palette[TAKE_NAME_INK].css, x + 2, y + 12, w - 4);
            }
        }
    }
}
