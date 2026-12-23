import { transportStore } from '#/modules/Transport/stores';

import { type TimelineRenderer } from '../../models/RendererBackend';
import { type TimelineRenderModel } from '../../models/TimelineRenderModel';
import {
    AUTOMATION_SUB_LANE_HEIGHT,
    getAutomationSubLaneTop,
    getRenderedTrackExtent,
    getRenderedTrackTops,
    VARIATION_LANE_HEIGHT,
} from '../../models/TimelineTrackExtent';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { drawClip } from './clipDrawing';
import { CLIP_LABEL_FONT, fitClipLabel } from './clipLabel';
import { forEachInlineAutomationSegment, inlineAutomationColor } from './inlineAutomationEnvelope';
import { getTimelineGridLines } from './timelineGrid';
import {
    COMP_REGION_ALPHA,
    EMPTY_TRACK_HINT,
    emptyTrackTitle,
    folderRowTitle,
    LOOP_EDGE_ALPHA,
    PLAYHEAD_HALF_HEAD,
    PLAYHEAD_HEAD_HEIGHT,
    SELECTED_ROW_LINE_ALPHA,
    SELECTED_ROW_LINE_CSS_PX,
    TAKE_BORDER_ALPHA,
    TAKE_FILL_ALPHA,
    TAKE_ROW_HEIGHT,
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
        drawLoopRegion(ctx, model, palette, height);
        drawGrid(ctx, model, palette, width, height, dpr);
        drawClips(ctx, model, palette, width, height);
        drawInlineAutomation(ctx, model, palette, width, height);
        drawTakeLanes(ctx, model, palette, height);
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

/** The lines on a selected row, on whole device pixels of the scrolled canvas. */
function drawSelectedRowLines(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    { width, top, bottom, dpr }: { width: number; top: number; bottom: number; dpr: number }
): void {
    const snap = (edge: number) => Math.round((edge - model.scrollY) * dpr) / dpr + model.scrollY;
    for (const y of [snap(top), snap(bottom) - SELECTED_ROW_LINE_CSS_PX]) {
        fillWithAlpha(ctx, palette.textTertiary.css, SELECTED_ROW_LINE_ALPHA, 0, y, width, SELECTED_ROW_LINE_CSS_PX);
    }
}

/** Backgrounds, row lines and the folder and variation-lane names, all under the grid. */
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

        ctx.fillStyle = isFolder ? palette.folderRow.css : palette.lane.css;
        ctx.fillRect(0, top, width, track.height);
        if (track.id === model.selectedTrackId) {
            drawSelectedRowLines(ctx, model, palette, { width, top, bottom: top + track.height, dpr });
        } else {
            fillWithAlpha(ctx, palette.rowLine.css, 1, 0, top + track.height - 1, width, 1);
        }
        if (isFolder) {
            fillLaneText(
                ctx,
                folderRowTitle(track),
                palette.textSecondary.css,
                10,
                top + track.height / 2 + 4,
                width - 20
            );
        }

        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = top + track.height + index * VARIATION_LANE_HEIGHT;
            ctx.fillStyle = palette.folderRow.css;
            ctx.fillRect(0, laneTop, width, VARIATION_LANE_HEIGHT);
            fillWithAlpha(ctx, palette.rowLine.css, 1, 0, laneTop + VARIATION_LANE_HEIGHT - 1, width, 1);
            fillLaneText(ctx, lane.name, palette.textTertiary.css, 4, laneTop + 16, width - 8);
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
    for (const line of lines) {
        const x = Math.round((line.beat - viewportStartBeat) * pixelsPerBeat * dpr) / dpr;
        if (x < 0 || x > width) {
            continue;
        }
        ctx.fillStyle = line.strong ? palette.gridBar.css : palette.gridBeat.css;
        ctx.fillRect(x, model.scrollY, 1, viewportHeight);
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

    // Horizontal viewport cull — mirrors the WebGPU renderer. Skip any clip whose
    // x-range lies entirely left of 0 or right of the canvas width.
    const isClipVisible = (clip: { startBeat: number; endBeat: number }): boolean => {
        const x = (clip.startBeat - viewportStartBeat) * pixelsPerBeat;
        const w = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
        return x + w >= 0 && x <= width;
    };

    for (const track of tracks) {
        if (track.kind === 'folder') {
            continue;
        }
        const y = yOffsets[track.index]!;
        const h = track.height;

        if (isSpanVisible(model, viewportHeight, y, h)) {
            if (track.clips.length === 0) {
                const name = emptyTrackTitle(track);
                fillLaneText(ctx, name, palette.textSecondary.css, 8, y + h / 2, width - 16);
                fillLaneText(ctx, EMPTY_TRACK_HINT, palette.textTertiary.css, 8, y + h / 2 + 14, width - 16);
            }
            for (const clip of track.clips) {
                if (isClipVisible(clip)) {
                    drawClip(ctx, clip, model, y, h, track.muted);
                }
            }
        }

        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = y + h + index * VARIATION_LANE_HEIGHT;
            if (!isSpanVisible(model, viewportHeight, laneTop, VARIATION_LANE_HEIGHT)) {
                continue;
            }
            for (const clip of lane.clips) {
                if (isClipVisible(clip)) {
                    drawClip(ctx, clip, model, laneTop, VARIATION_LANE_HEIGHT, track.muted);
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
            ctx.lineWidth = 2;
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

/** Drawn in screen space, so the head stays at the top however far the tracks are scrolled. */
function drawPlayhead(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    height: number,
    dpr: number
): void {
    const { playheadPosition, viewportStartBeat, pixelsPerBeat } = model;
    const x = Math.round((playheadPosition - viewportStartBeat) * pixelsPerBeat * dpr) / dpr;

    ctx.fillStyle = palette.lit.css;
    ctx.fillRect(x, 0, 1, height);

    ctx.beginPath();
    ctx.moveTo(x + 0.5 - PLAYHEAD_HALF_HEAD, 0);
    ctx.lineTo(x + 0.5 + PLAYHEAD_HALF_HEAD, 0);
    ctx.lineTo(x + 0.5, PLAYHEAD_HEAD_HEIGHT);
    ctx.closePath();
    ctx.fill();
}

function drawTakeLanes(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    viewportHeight: number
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

        for (let index = 0; index < lane.takes.length; index++) {
            const take = lane.takes[index]!;
            const x = (take.startBeat - viewportStartBeat) * pixelsPerBeat;
            const w = (take.endBeat - take.startBeat) * pixelsPerBeat;
            const y = trackY + h - TAKE_ROW_HEIGHT * (index + 1) - 2;

            const state = take.selected ? 'selected' : 'unselected';

            fillWithAlpha(ctx, palette.textPrimary.css, TAKE_FILL_ALPHA[state], x, y, w, TAKE_ROW_HEIGHT - 1);
            ctx.globalAlpha = TAKE_BORDER_ALPHA[state];
            ctx.strokeStyle = palette.textPrimary.css;
            ctx.lineWidth = 1;
            ctx.strokeRect(x, y, w, TAKE_ROW_HEIGHT - 1);
            ctx.globalAlpha = 1;

            fillLaneText(ctx, take.name, palette.textSecondary.css, x + 2, y + 12, w - 4);
        }

        for (const region of lane.activeCompRegions) {
            const x = (region.startBeat - viewportStartBeat) * pixelsPerBeat;
            const w = (region.endBeat - region.startBeat) * pixelsPerBeat;
            fillWithAlpha(ctx, palette.comp.css, COMP_REGION_ALPHA, x, trackY, w, h);
        }
    }
}

function drawLoopRegion(
    ctx: CanvasRenderingContext2D,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    viewportHeight: number
): void {
    const transport = transportStore.value;
    if (!transport?.isLooping) {
        return;
    }

    const { pixelsPerBeat, viewportStartBeat, scrollY } = model;
    const x1 = (transport.loopStart - viewportStartBeat) * pixelsPerBeat;
    const x2 = (transport.loopEnd - viewportStartBeat) * pixelsPerBeat;

    ctx.globalAlpha = LOOP_EDGE_ALPHA;
    ctx.strokeStyle = palette.textTertiary.css;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x1, scrollY);
    ctx.lineTo(x1, scrollY + viewportHeight);
    ctx.moveTo(x2, scrollY);
    ctx.lineTo(x2, scrollY + viewportHeight);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
}
