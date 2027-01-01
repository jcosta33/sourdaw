import { type TimelineRenderModel } from '../../models/TimelineRenderModel';
import { getRenderedTrackExtent } from '../../models/TimelineTrackExtent';

import {
    clipLabelRasterBounds,
    type ClipLabelTexture,
    type ClipLabelTextureCache,
} from './createClipLabelTextureCache';
import { createWebGpuInlineAutomationPass } from './createWebGpuInlineAutomationPass';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';
import {
    getRowStacking,
    hasInlineMidiContent,
    inlineMidiUnderTakeLabel,
    type RowGround,
    takeLabelBackingBox,
    takeLinePixels,
    type TakeNameBox,
    trackRowGround,
} from './timelineRows';
import { chooseWaveformBinStep, countVisibleWaveformBins, createWebGpuClipPass } from './webGpuClipPass';
import {
    type AddTimelineLabel,
    type ContentPlan,
    type ContentQuads,
    type FrameSize,
    type TimelineLabel,
} from './webGpuClipPassTypes';
import { FLOATS_PER_VERTEX, type QuadBatch, VERTICES_PER_QUAD } from './webGpuQuadBatch';
import {
    type AcquireLabel,
    drawTakeLanes,
    inkWidth,
    type LaidTakeLane,
    layOutTakeLanes,
    type TakeName,
    takeNameBoxes,
} from './webGpuTakeLanes';
import { webGpuTimelinePass } from './webGpuTimelinePass';

const {
    countReservedQuads,
    drawGrid,
    drawPlayhead,
    drawRows,
    FLOATS_PER_TEXT_QUAD,
    getClipRows,
    MAX_CLIP_LABELS,
    MAX_LABELS,
    MAX_LANE_LABELS,
    pushTexturedQuad,
    WAVEFORM_SHARE,
} = webGpuTimelinePass;

export type WebGpuTimelineFrameSurface = {
    device: GPUDevice;
    gpuContext: GPUCanvasContext;
    pipeline: GPURenderPipeline;
    textPipeline: GPURenderPipeline;
    labelCache: ClipLabelTextureCache;
    batch: QuadBatch;
    textCpuBuf: Float32Array;
    textGpuBuf: GPUBuffer;
    gpuBuffer: { current: GPUBuffer };
    canvasSize: { width: number; height: number };
    ceiling: number;
    waveformBinStep: number;
};

type TimelineLabelBatchInput = {
    labelCache: ClipLabelTextureCache;
    dpr: number;
    textCpuBuf: Float32Array;
    width: number;
    height: number;
};

type TimelineLabelBatch = {
    bindGroups: GPUBindGroup[];
    addLabel: AddTimelineLabel;
    acquireLabel: AcquireLabel;
    queueLabel: (label: ClipLabelTexture, at: TimelineLabel) => boolean;
    setLimit: (limit: number) => void;
    resetToLaneLabels: (laneLabels: number) => void;
    readonly textOffset: number;
};

function createTimelineLabelBatch(input: TimelineLabelBatchInput): TimelineLabelBatch {
    const { labelCache, dpr, textCpuBuf, width, height } = input;
    const bindGroups: GPUBindGroup[] = [];
    let textOffset = 0;
    let labelLimit = MAX_LANE_LABELS;

    const queueLabel = (label: ClipLabelTexture, at: TimelineLabel): boolean => {
        if (bindGroups.length >= labelLimit) {
            return false;
        }

        // Snap to whole device pixels and take the quad's size straight
        // from the raster so texels map 1:1 without sub-texel shimmer.
        const { left: x1, top: y1, right: x2, bottom: y2 } = clipLabelRasterBounds(label, at, dpr);
        textOffset = pushTexturedQuad(textCpuBuf, textOffset, {
            x1,
            y1,
            x2,
            y2,
            width,
            height,
        });
        bindGroups.push(label.bindGroup);
        return true;
    };

    const acquireLabel: AcquireLabel = (at) => labelCache.acquire({ ...at, dpr });

    const addLabel: AddTimelineLabel = (at) => {
        if (bindGroups.length >= labelLimit) {
            return 0;
        }
        const label = acquireLabel(at);
        if (!label) {
            return 0;
        }
        queueLabel(label, at);
        return inkWidth(label, dpr);
    };

    return {
        bindGroups,
        addLabel,
        acquireLabel,
        queueLabel,
        setLimit: (limit: number) => {
            labelLimit = limit;
        },
        resetToLaneLabels: (laneLabels: number) => {
            bindGroups.length = laneLabels;
            textOffset = laneLabels * FLOATS_PER_TEXT_QUAD;
        },
        get textOffset(): number {
            return textOffset;
        },
    };
}

type TakeLabelBackings = Map<TakeName, { bounds: TakeNameBox; ground: RowGround; queued: boolean }>;

function createTakeLabelBackings(
    model: TimelineRenderModel,
    takeLanes: readonly LaidTakeLane[],
    dpr: number
): TakeLabelBackings {
    const backings: TakeLabelBackings = new Map();
    const view = { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr };
    for (const { lane, trackTop, takes } of takeLanes) {
        const track = model.tracks.find(
            (candidate) => candidate.id === lane.trackId && hasInlineMidiContent(candidate)
        );
        if (!track) {
            continue;
        }
        const ground = trackRowGround(track.kind);
        for (const { take, box, name } of takes) {
            if (!name) {
                continue;
            }
            const line = Math.min(takeLinePixels(take.selected, dpr), box.bottom - box.top);
            const raster = clipLabelRasterBounds(name.texture, name.label, dpr);
            const backing = takeLabelBackingBox(box, line, raster, dpr);
            if (backing && inlineMidiUnderTakeLabel(track, backing, trackTop, view)) {
                backings.set(name, { bounds: backing, ground, queued: false });
            }
        }
    }
    return backings;
}

function drawTakeLabelBackings(batch: QuadBatch, palette: TimelinePalette, backings: TakeLabelBackings): void {
    for (const { bounds, ground, queued } of backings.values()) {
        if (!queued) {
            continue;
        }
        batch.ink(palette[ground].rgba);
        batch.rect(bounds.left, bounds.top, bounds.right, bounds.bottom);
    }
}

type TimelineFramePass = {
    surface: WebGpuTimelineFrameSurface;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    size: FrameSize;
    dpr: number;
    batch: QuadBatch;
    labels: TimelineLabelBatch;
    clips: ReturnType<typeof createWebGpuClipPass>;
    takeNames: ReturnType<typeof takeNameBoxes>;
    takeLanes: ReturnType<typeof layOutTakeLanes>;
    takeBackings: TakeLabelBackings;
    backgroundQuads: number;
    laneLabels: number;
};

function drawClipContent(pass: TimelineFramePass, allowed: ContentQuads | null): ContentQuads {
    const { batch, labels } = pass;
    batch.rewind(pass.backgroundQuads);
    labels.resetToLaneLabels(pass.laneLabels);
    const content: ContentPlan = { used: { notes: 0, waveform: 0, hints: 0 }, allowed };
    for (const row of getClipRows(pass.model, pass.size, pass.takeNames)) {
        const stacking = getRowStacking(row.clips);
        for (const [index, clip] of row.clips.entries()) {
            pass.clips.drawClip(clip, row, content, stacking?.[index]);
        }
    }
    return content.used;
}

function drawClipContentWithBudget(pass: TimelineFramePass): {
    clipQuads: number;
    clipLabels: number;
    reservedQuads: number;
} {
    const { batch } = pass;
    const reservedQuads = countReservedQuads(pass.model, pass.size, pass.takeLanes) + pass.takeBackings.size;
    const clipLimit = pass.surface.ceiling - reservedQuads;
    batch.limitTo(clipLimit);
    drawClipContent(pass, null);
    if (batch.dropped) {
        // Past the ceiling: hold back room for everything that is kept, then hand the
        // rest to notes, waveforms and placeholder bars in that order.
        batch.countOnly();
        const wanted = drawClipContent(pass, null);
        const kept = batch.count - pass.backgroundQuads - wanted.notes - wanted.waveform - wanted.hints;
        const spare = Math.max(0, clipLimit - pass.backgroundQuads - kept);
        const notes = Math.min(wanted.notes, spare);
        const waveform = Math.min(wanted.waveform, spare - notes);
        batch.limitTo(clipLimit);
        drawClipContent(pass, { notes, waveform, hints: spare - notes - waveform });
    }
    return { clipQuads: batch.count, clipLabels: pass.labels.bindGroups.length, reservedQuads };
}

type TimelineFrameDraw = {
    palette: TimelinePalette;
    labels: TimelineLabelBatch;
    backgroundQuads: number;
    laneLabels: number;
    clipQuads: number;
    clipLabels: number;
    overlayQuads: number;
};

function uploadTimelineFrame(surface: WebGpuTimelineFrameSurface, frame: TimelineFrameDraw): void {
    const { device, batch, textCpuBuf, textGpuBuf } = surface;
    const { labels } = frame;
    // The batch grew while this frame was written. Frames that drew from the old buffer
    // are already submitted and this one is not yet encoded, so it can be destroyed.
    if (surface.gpuBuffer.current.size < batch.data.byteLength) {
        surface.gpuBuffer.current.destroy();
        surface.gpuBuffer.current = device.createBuffer({
            size: batch.data.byteLength,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
    }

    // Upload vertex data
    device.queue.writeBuffer(
        surface.gpuBuffer.current,
        0,
        batch.data,
        0,
        batch.count * VERTICES_PER_QUAD * FLOATS_PER_VERTEX
    );
    if (labels.bindGroups.length > 0) {
        device.queue.writeBuffer(textGpuBuf, 0, textCpuBuf, 0, labels.bindGroups.length * FLOATS_PER_TEXT_QUAD);
    }
}

function recordTimelineFrame(surface: WebGpuTimelineFrameSurface, frame: TimelineFrameDraw): void {
    const { device, gpuContext, pipeline, textPipeline, textGpuBuf, batch } = surface;
    const { labels, palette } = frame;
    const encoder = device.createCommandEncoder();
    const textureView = gpuContext.getCurrentTexture().createView();
    const [red, green, blue, alpha] = palette.lane.rgba;
    const renderPass = encoder.beginRenderPass({
        colorAttachments: [
            {
                view: textureView,
                clearValue: { r: red, g: green, b: blue, a: alpha },
                loadOp: 'clear',
                storeOp: 'store',
            },
        ],
    });

    const drawQuads = (from: number, to: number): void => {
        if (to <= from) {
            return;
        }
        renderPass.setPipeline(pipeline);
        renderPass.setVertexBuffer(0, surface.gpuBuffer.current);
        renderPass.draw((to - from) * VERTICES_PER_QUAD, 1, from * VERTICES_PER_QUAD);
    };

    const drawLabels = (from: number, to: number): void => {
        if (to <= from) {
            return;
        }
        renderPass.setPipeline(textPipeline);
        renderPass.setVertexBuffer(0, textGpuBuf);
        for (let index = from; index < to; index++) {
            const bindGroup = labels.bindGroups[index];
            if (bindGroup) {
                renderPass.setBindGroup(0, bindGroup);
                renderPass.draw(VERTICES_PER_QUAD, 1, index * VERTICES_PER_QUAD);
            }
        }
    };

    // Painter's order. The playhead comes after every label so no name covers it.
    drawQuads(0, frame.backgroundQuads);
    drawLabels(0, frame.laneLabels);
    drawQuads(frame.backgroundQuads, frame.clipQuads);
    drawLabels(frame.laneLabels, frame.clipLabels);
    drawQuads(frame.clipQuads, frame.overlayQuads);
    drawLabels(frame.clipLabels, labels.bindGroups.length);
    drawQuads(frame.overlayQuads, batch.count);

    renderPass.end();
    device.queue.submit([encoder.finish()]);
}

function submitTimelineFrame(surface: WebGpuTimelineFrameSurface, frame: TimelineFrameDraw): void {
    uploadTimelineFrame(surface, frame);
    recordTimelineFrame(surface, frame);

    // Only now is it safe to destroy anything this frame's eviction
    // wanted gone: the command buffer referencing those textures has
    // been submitted, and the implementation keeps them alive until the
    // GPU is finished with it.
    surface.labelCache.endFrame();
}

type TimelineBackdropInput = {
    batch: QuadBatch;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    size: FrameSize;
    dpr: number;
    labels: TimelineLabelBatch;
};

function drawTimelineBackdrop(input: TimelineBackdropInput) {
    const { batch, model, palette, size, dpr, labels } = input;
    const automation = createWebGpuInlineAutomationPass(model, size, batch, palette);
    drawRows({ batch, model, palette, size, addLabel: labels.addLabel });
    let rowTop = -model.scrollY * dpr;
    for (const track of model.tracks) {
        automation.collectTrackRows(track, rowTop);
        rowTop += getRenderedTrackExtent(track) * dpr;
    }
    automation.drawBackings();
    drawGrid(batch, model, palette, size);
    return automation;
}

function drawTakeOverlay(pass: TimelineFramePass): number {
    const { batch, labels, model, palette, dpr, size, surface, takeLanes, takeBackings } = pass;
    batch.limitTo(surface.ceiling);
    labels.setLimit(MAX_LABELS);
    drawTakeLanes(
        {
            batch,
            palette,
            queueName: (name) => {
                const queued = labels.queueLabel(name.texture, name.label);
                const backing = takeBackings.get(name);
                if (backing) {
                    backing.queued = queued;
                }
            },
        },
        model,
        dpr,
        takeLanes
    );
    drawTakeLabelBackings(batch, palette, takeBackings);
    const overlayQuads = batch.count;
    drawPlayhead(batch, model, palette, size);
    return overlayQuads;
}

export function renderWebGpuTimelineFrame(surface: WebGpuTimelineFrameSurface, model: TimelineRenderModel): void {
    const { width, height } = surface.canvasSize;
    if (width <= 0 || height <= 0) {
        return;
    }
    const dpr = window.devicePixelRatio || 1;
    const size: FrameSize = { width, height, dpr };
    const palette = readTimelinePalette();
    const { batch } = surface;
    batch.begin(width, height);

    const labels = createTimelineLabelBatch({
        labelCache: surface.labelCache,
        dpr,
        textCpuBuf: surface.textCpuBuf,
        width,
        height,
    });
    const takeLanes = layOutTakeLanes(model, palette, size, labels.acquireLabel);
    const takeNames = takeNameBoxes(takeLanes, dpr);
    const takeBackings = createTakeLabelBackings(model, takeLanes, dpr);

    const automation = drawTimelineBackdrop({ batch, model, palette, size, dpr, labels });

    const backgroundQuads = batch.count;
    const laneLabels = labels.bindGroups.length;
    labels.setLimit(laneLabels + MAX_CLIP_LABELS);

    let waveformBins = 0;
    for (const row of getClipRows(model, size)) {
        for (const clip of row.clips) {
            waveformBins += countVisibleWaveformBins(clip, model, width / dpr);
        }
    }
    const waveformBudget = Math.max(1, Math.floor(surface.ceiling * WAVEFORM_SHARE));
    surface.waveformBinStep = chooseWaveformBinStep(surface.waveformBinStep, waveformBins, waveformBudget);

    const clips = createWebGpuClipPass({
        batch,
        model,
        palette,
        width,
        dpr,
        view: { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr },
        now: performance.now(),
        addLabel: labels.addLabel,
        binStep: surface.waveformBinStep,
    });
    const pass: TimelineFramePass = {
        surface,
        model,
        palette,
        size,
        dpr,
        batch,
        labels,
        clips,
        takeNames,
        takeLanes,
        takeBackings,
        backgroundQuads,
        laneLabels,
    };

    const { clipQuads, clipLabels, reservedQuads } = drawClipContentWithBudget(pass);
    automation.drawEnvelopes(surface.ceiling - reservedQuads - clipQuads);
    const overlayQuads = drawTakeOverlay(pass);

    submitTimelineFrame(surface, {
        palette,
        labels,
        backgroundQuads,
        laneLabels,
        clipQuads,
        clipLabels,
        overlayQuads,
    });
}
