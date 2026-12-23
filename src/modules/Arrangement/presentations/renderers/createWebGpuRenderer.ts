import { transportStore } from '#/modules/Transport/stores';

import { type TimelineRenderer } from '../../models/RendererBackend';
import { type TimelineRenderModel, type TrackRenderModel } from '../../models/TimelineRenderModel';
import { getRenderedTrackExtent, getRenderedTrackTops, VARIATION_LANE_HEIGHT } from '../../models/TimelineTrackExtent';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { CLIP_LABEL_ASCENT_CSS_PX, CLIP_LABEL_FONT } from './clipLabel';
import { createClipLabelTextureCache } from './createClipLabelTextureCache';
import { createWebGpuInlineAutomationPass } from './createWebGpuInlineAutomationPass';
import { getTimelineGridLines } from './timelineGrid';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';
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
import {
    type AddTimelineLabel,
    chooseWaveformBinStep,
    type ContentQuads,
    countVisibleWaveformBins,
    createWebGpuClipPass,
} from './webGpuClipPass';
import {
    BYTES_PER_QUAD,
    createQuadBatch,
    FLOATS_PER_VERTEX,
    type QuadBatch,
    VERTICES_PER_QUAD,
} from './webGpuQuadBatch';

type ClipRow = Pick<TrackRenderModel, 'color' | 'muted' | 'clips'> & { top: number; height: number };

function* getClipRows(model: TimelineRenderModel, dpr: number, viewportHeight: number): Generator<ClipRow> {
    let top = -model.scrollY * dpr;
    for (const track of model.tracks) {
        const height = track.height * dpr;
        const { color, muted } = track;
        if (top + height > 0 && top < viewportHeight) {
            yield { top, height, color, muted, clips: track.clips };
        }
        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneHeight = VARIATION_LANE_HEIGHT * dpr;
            const laneTop = top + height + index * laneHeight;
            if (laneTop + laneHeight > 0 && laneTop < viewportHeight) {
                yield { top: laneTop, height: laneHeight, color, muted, clips: lane.clips };
            }
        }
        top += getRenderedTrackExtent(track) * dpr;
    }
}

// ─── WGSL shaders ────────────────────────────────────────────────────────────
// Each vertex carries: xy (NDC) + rgba (f32 × 4) = 6 floats = 24 bytes
const WGSL_SHADER = /* wgsl */ `
struct VertexOut {
    @builtin(position) pos : vec4f,
    @location(0)       col : vec4f,
}

@vertex
fn vs_main(
    @location(0) xy : vec2f,
    @location(1) col: vec4f,
) -> VertexOut {
    var out : VertexOut;
    out.pos = vec4f(xy, 0.0, 1.0);
    out.col = col;
    return out;
}

@fragment
fn fs_main(@location(0) col: vec4f) -> @location(0) vec4f {
    return col;
}
`;

// Textured-quad shader for clip name labels. Each vertex carries xy (NDC) + uv.
const WGSL_TEXT_SHADER = /* wgsl */ `
struct TextVertexOut {
    @builtin(position) pos : vec4f,
    @location(0)       uv  : vec2f,
}

@group(0) @binding(0) var label_sampler : sampler;
@group(0) @binding(1) var label_texture : texture_2d<f32>;

@vertex
fn vs_text(
    @location(0) xy : vec2f,
    @location(1) uv : vec2f,
) -> TextVertexOut {
    var out : TextVertexOut;
    out.pos = vec4f(xy, 0.0, 1.0);
    out.uv = uv;
    return out;
}

@fragment
fn fs_text(@location(0) uv: vec2f) -> @location(0) vec4f {
    return textureSample(label_texture, label_sampler, uv);
}
`;

/** Quads the vertex buffer starts with, and the most it grows to. */
const INITIAL_QUADS = 32768;
const MAX_QUADS = 131072;
/** Waveforms are merged before they would take more of the ceiling than this. */
const WAVEFORM_SHARE = 0.75;
const PLAYHEAD_QUADS = 2;
const TAKE_QUADS = 5;

// Floats per text vertex: xy (2) + uv (2) = 4
const FLOATS_PER_TEXT_VERTEX = 4;
const FLOATS_PER_TEXT_QUAD = VERTICES_PER_QUAD * FLOATS_PER_TEXT_VERTEX;
// One quad per visible label. Lane text has its own allowance, so it takes no name from a clip.
const MAX_LANE_LABELS = 128;
const MAX_CLIP_LABELS = 512;
const MAX_LABELS = MAX_LANE_LABELS + MAX_CLIP_LABELS;

type FrameSize = { width: number; height: number; dpr: number };

/** The lines on a selected row, on whole device pixels. */
function drawSelectedRowLines(
    batch: QuadBatch,
    palette: TimelinePalette,
    { width, top, bottom, dpr }: { width: number; top: number; bottom: number; dpr: number }
): void {
    const thickness = Math.max(1, Math.round(SELECTED_ROW_LINE_CSS_PX * dpr));
    for (const y of [Math.round(top), Math.round(bottom) - thickness]) {
        batch.rect(0, y, width, y + thickness, palette.textTertiary.rgba, SELECTED_ROW_LINE_ALPHA);
    }
}

/** Row backgrounds, row lines and the names that belong to a lane rather than a clip. */
function drawRows(
    batch: QuadBatch,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    { width, height, dpr }: FrameSize,
    addLabel: AddTimelineLabel
): void {
    let top = -model.scrollY * dpr;
    for (const track of model.tracks) {
        const rowHeight = track.height * dpr;
        const extent = getRenderedTrackExtent(track) * dpr;
        if (top + extent <= 0 || top >= height) {
            top += extent;
            continue;
        }
        const isFolder = track.kind === 'folder';
        const bottom = top + rowHeight;
        const topCss = top / dpr;
        const widthCss = width / dpr;

        batch.rect(0, top, width, bottom, isFolder ? palette.folderRow.rgba : palette.lane.rgba);
        if (track.id === model.selectedTrackId) {
            drawSelectedRowLines(batch, palette, { width, top, bottom, dpr });
        } else {
            batch.rect(0, bottom - dpr, width, bottom, palette.rowLine.rgba);
        }

        if (isFolder) {
            addLabel(
                folderRowTitle(track),
                CLIP_LABEL_FONT,
                palette.textSecondary.css,
                10,
                topCss + track.height / 2 + 4,
                widthCss - 20
            );
        } else if (track.clips.length === 0) {
            const middle = topCss + track.height / 2;
            const name = emptyTrackTitle(track);
            addLabel(name, CLIP_LABEL_FONT, palette.textSecondary.css, 8, middle, widthCss - 16);
            addLabel(EMPTY_TRACK_HINT, CLIP_LABEL_FONT, palette.textTertiary.css, 8, middle + 14, widthCss - 16);
        }

        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = bottom + index * VARIATION_LANE_HEIGHT * dpr;
            const laneBottom = laneTop + VARIATION_LANE_HEIGHT * dpr;
            batch.rect(0, laneTop, width, laneBottom, palette.folderRow.rgba);
            batch.rect(0, laneBottom - dpr, width, laneBottom, palette.rowLine.rgba);
            const baseline = laneTop / dpr + 16;
            addLabel(lane.name, CLIP_LABEL_FONT, palette.textTertiary.css, 4, baseline, widthCss - 8);
        }
        top += extent;
    }
}

function drawLoopRegion(
    batch: QuadBatch,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    { height, dpr }: FrameSize
): void {
    const transport = transportStore.value;
    if (!transport?.isLooping) {
        return;
    }
    const perBeat = model.pixelsPerBeat * dpr;
    const start = (transport.loopStart - model.viewportStartBeat) * perBeat;
    const end = (transport.loopEnd - model.viewportStartBeat) * perBeat;

    for (let y = 0; y < height; y += 8 * dpr) {
        batch.rect(start, y, start + dpr, y + 4 * dpr, palette.textTertiary.rgba, LOOP_EDGE_ALPHA);
        batch.rect(end, y, end + dpr, y + 4 * dpr, palette.textTertiary.rgba, LOOP_EDGE_ALPHA);
    }
}

function drawGrid(
    batch: QuadBatch,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    { width, height, dpr }: FrameSize
): void {
    const { viewportStartBeat, pixelsPerBeat } = model;
    const toBeat = viewportStartBeat + width / dpr / pixelsPerBeat;
    const thickness = Math.max(1, Math.round(dpr));
    for (const line of getTimelineGridLines(viewportStartBeat, toBeat, pixelsPerBeat)) {
        const x = Math.round((line.beat - viewportStartBeat) * pixelsPerBeat * dpr);
        if (x < 0 || x > width) {
            continue;
        }
        const ink = line.strong ? palette.gridBar : palette.gridBeat;
        batch.rect(x, 0, x + thickness, height, ink.rgba);
    }
}

/** The take lanes whose track row is on the canvas, with where that row is. */
function* getVisibleTakeLanes(model: TimelineRenderModel, { height, dpr }: FrameSize) {
    const takeState = takeLaneStore.value;
    if (!takeState || takeState.lanes.length === 0) {
        return;
    }
    const tops = getRenderedTrackTops(model.tracks);

    for (const lane of takeState.lanes) {
        const trackIndex = model.tracks.findIndex((track) => track.id === lane.trackId);
        const track = model.tracks[trackIndex];
        if (!track) {
            continue;
        }
        const trackTop = (tops[trackIndex]! - model.scrollY) * dpr;
        const trackBottom = trackTop + track.height * dpr;
        if (trackBottom <= 0 || trackTop >= height) {
            continue;
        }
        yield { lane, trackTop, trackBottom };
    }
}

/** Quads the take lanes and playhead need, held back from the clips and envelopes before them. */
function countReservedQuads(model: TimelineRenderModel, size: FrameSize): number {
    let quads = PLAYHEAD_QUADS;
    for (const { lane } of getVisibleTakeLanes(model, size)) {
        quads += lane.takes.length * TAKE_QUADS + lane.activeCompRegions.length;
    }
    return quads;
}

function drawTakeLanes(
    batch: QuadBatch,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    size: FrameSize,
    addLabel: AddTimelineLabel
): void {
    const { dpr } = size;
    const perBeat = model.pixelsPerBeat * dpr;

    for (const { lane, trackTop, trackBottom } of getVisibleTakeLanes(model, size)) {
        for (const [index, take] of lane.takes.entries()) {
            const left = (take.startBeat - model.viewportStartBeat) * perBeat;
            const right = (take.endBeat - model.viewportStartBeat) * perBeat;
            const top = trackBottom - (TAKE_ROW_HEIGHT * (index + 1) + 2) * dpr;
            const bottom = top + (TAKE_ROW_HEIGHT - 1) * dpr;
            const state = take.selected ? 'selected' : 'unselected';
            const ink = palette.textPrimary.rgba;

            batch.rect(left, top, right, bottom, ink, TAKE_FILL_ALPHA[state]);
            batch.rect(left, top, right, top + dpr, ink, TAKE_BORDER_ALPHA[state]);
            batch.rect(left, bottom - dpr, right, bottom, ink, TAKE_BORDER_ALPHA[state]);
            batch.rect(left, top, left + dpr, bottom, ink, TAKE_BORDER_ALPHA[state]);
            batch.rect(right - dpr, top, right, bottom, ink, TAKE_BORDER_ALPHA[state]);
            addLabel(
                take.name,
                CLIP_LABEL_FONT,
                palette.textSecondary.css,
                left / dpr + 2,
                top / dpr + 12,
                (right - left) / dpr - 4
            );
        }

        for (const region of lane.activeCompRegions) {
            const left = (region.startBeat - model.viewportStartBeat) * perBeat;
            const right = (region.endBeat - model.viewportStartBeat) * perBeat;
            batch.rect(left, trackTop, right, trackBottom, palette.comp.rgba, COMP_REGION_ALPHA);
        }
    }
}

function drawPlayhead(
    batch: QuadBatch,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    { width, height, dpr }: FrameSize
): void {
    const x = Math.round((model.playheadPosition - model.viewportStartBeat) * model.pixelsPerBeat * dpr);
    const thickness = Math.max(1, Math.round(dpr));
    const center = x + thickness / 2;
    const half = PLAYHEAD_HALF_HEAD * dpr;
    // The head reaches either side of the line, so it can show while the line itself does not.
    if (center + half <= 0 || center - half >= width) {
        return;
    }
    const headBottom = PLAYHEAD_HEAD_HEIGHT * dpr;
    const lit = palette.lit.rgba;

    batch.rect(x, 0, x + thickness, height, lit);
    batch.quad(center - half, 0, center + half, 0, center, headBottom, center, headBottom, lit, lit, 0, 0, 1);
}

/** Push a screen-space textured quad (xy + uv per vertex) covering the whole source texture. */
function pushTexturedQuad(
    buf: Float32Array,
    offset: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    w: number,
    h: number
): number {
    const nx1 = (x1 / w) * 2 - 1;
    const nx2 = (x2 / w) * 2 - 1;
    const ny1 = 1 - (y1 / h) * 2;
    const ny2 = 1 - (y2 / h) * 2;

    // prettier-ignore
    const verts: number[] = [
        nx1, ny1, 0, 0,
        nx2, ny1, 1, 0,
        nx1, ny2, 0, 1,
        nx2, ny1, 1, 0,
        nx2, ny2, 1, 1,
        nx1, ny2, 0, 1,
    ];
    buf.set(verts, offset);
    return offset + FLOATS_PER_TEXT_QUAD;
}

// ─── Main factory ─────────────────────────────────────────────────────────────
export async function createWebGpuRenderer(canvas: HTMLCanvasElement): Promise<TimelineRenderer | null> {
    if (!navigator.gpu) {
        return null;
    }

    try {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            return null;
        }

        const device = await adapter.requestDevice();
        const gpuContext = canvas.getContext('webgpu');
        if (!gpuContext) {
            return null;
        }

        const format = navigator.gpu.getPreferredCanvasFormat();
        gpuContext.configure({ device, format, alphaMode: 'premultiplied' });

        // ─── Shader & pipeline ────────────────────────────────────────────
        const shaderModule = device.createShaderModule({ code: WGSL_SHADER });

        const pipeline = device.createRenderPipeline({
            layout: 'auto',
            vertex: {
                module: shaderModule,
                entryPoint: 'vs_main',
                buffers: [
                    {
                        arrayStride: FLOATS_PER_VERTEX * 4, // bytes
                        attributes: [
                            { shaderLocation: 0, offset: 0, format: 'float32x2' }, // xy
                            { shaderLocation: 1, offset: 2 * 4, format: 'float32x4' }, // rgba
                        ],
                    },
                ],
            },
            fragment: {
                module: shaderModule,
                entryPoint: 'fs_main',
                targets: [
                    {
                        format,
                        blend: {
                            color: {
                                srcFactor: 'src-alpha',
                                dstFactor: 'one-minus-src-alpha',
                                operation: 'add',
                            },
                            alpha: {
                                srcFactor: 'one',
                                dstFactor: 'one-minus-src-alpha',
                                operation: 'add',
                            },
                        },
                    },
                ],
            },
            primitive: { topology: 'triangle-list' },
        });

        // ─── Clip label (text) pipeline ───────────────────────────────────
        // WebGPU draws no text of its own; labels are rasterised to an
        // OffscreenCanvas 2D context, uploaded as textures and composited here
        // as one quad each. Alpha is premultiplied by the upload, so the source
        // factor is `one` rather than `src-alpha`.
        const textShaderModule = device.createShaderModule({ code: WGSL_TEXT_SHADER });
        const textPipeline = device.createRenderPipeline({
            layout: 'auto',
            vertex: {
                module: textShaderModule,
                entryPoint: 'vs_text',
                buffers: [
                    {
                        arrayStride: FLOATS_PER_TEXT_VERTEX * 4,
                        attributes: [
                            { shaderLocation: 0, offset: 0, format: 'float32x2' }, // xy
                            { shaderLocation: 1, offset: 2 * 4, format: 'float32x2' }, // uv
                        ],
                    },
                ],
            },
            fragment: {
                module: textShaderModule,
                entryPoint: 'fs_text',
                targets: [
                    {
                        format,
                        blend: {
                            color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                        },
                    },
                ],
            },
            primitive: { topology: 'triangle-list' },
        });

        const labelSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
        const labelCache = createClipLabelTextureCache({
            device,
            bindGroupLayout: textPipeline.getBindGroupLayout(0),
            sampler: labelSampler,
            // One frame can draw up to `MAX_LABELS` distinct names, so the cache
            // has to be able to hold that many or every frame throws away work
            // the next one immediately redoes. Retaining less is safe — the
            // cache pins the open frame's entries — but it is not free, so the
            // two numbers are deliberately the same one.
            maxCachedLabels: MAX_LABELS,
        });

        // ─── Vertex buffer (CPU-mapped every frame) ───────────────────────
        const ceiling = Math.min(MAX_QUADS, Math.floor(device.limits.maxBufferSize / BYTES_PER_QUAD));
        const batch = createQuadBatch(INITIAL_QUADS, ceiling);

        function createRectBuffer(): GPUBuffer {
            return device.createBuffer({
                size: batch.data.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
        }
        let gpuBuf = createRectBuffer();
        let waveformBinStep = 1;

        const textCpuBuf = new Float32Array(MAX_LABELS * FLOATS_PER_TEXT_QUAD);
        const textGpuBuf = device.createBuffer({
            size: MAX_LABELS * FLOATS_PER_TEXT_QUAD * 4,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });

        let canvasW = canvas.width;
        let canvasH = canvas.height;

        // ─── Per-frame render ─────────────────────────────────────────────
        function render(model: TimelineRenderModel): void {
            const w = canvasW;
            const h = canvasH;
            if (w <= 0 || h <= 0) {
                return;
            }
            const dpr = window.devicePixelRatio || 1;
            const size = { width: w, height: h, dpr };
            const palette = readTimelinePalette();
            batch.begin(w, h);

            // Labels are collected while the rects are written, and composited between them.
            let textOffset = 0;
            const labelBindGroups: GPUBindGroup[] = [];
            let labelLimit = MAX_LANE_LABELS;

            const addLabel: AddTimelineLabel = (text, font, fill, xCssPx, baselineYCssPx, maxWidthCssPx) => {
                if (labelBindGroups.length >= labelLimit) {
                    return;
                }
                const label = labelCache.acquire({ text, font, fill, maxWidthCssPx, dpr });
                if (!label) {
                    return;
                }

                // Snap to whole device pixels and take the quad's size straight
                // from the raster. The sampler filters linearly, so a quad that
                // lands a fraction of a texel off the grid — which the scroll
                // offset and any non-integer zoom guarantee — resolves as a
                // blur that crawls as the timeline moves. Integer origin plus
                // the raster's own device-px extent maps texels 1:1.
                const x1 = Math.round(xCssPx * dpr + label.offsetXDevicePx);
                const y1 = Math.round((baselineYCssPx - CLIP_LABEL_ASCENT_CSS_PX) * dpr + label.offsetYDevicePx);
                textOffset = pushTexturedQuad(
                    textCpuBuf,
                    textOffset,
                    x1,
                    y1,
                    // The raster is sized to the glyph run, not to the clip, so
                    // the quad has to be too — using the clip's width here would
                    // stretch a short name across the whole clip.
                    x1 + label.widthDevicePx,
                    y1 + label.heightDevicePx,
                    w,
                    h
                );
                labelBindGroups.push(label.bindGroup);
            };

            const automation = createWebGpuInlineAutomationPass(model, size, batch, palette);
            drawRows(batch, model, palette, size, addLabel);
            let rowTop = -model.scrollY * dpr;
            for (const track of model.tracks) {
                automation.collectTrackRows(track, rowTop);
                rowTop += getRenderedTrackExtent(track) * dpr;
            }
            automation.drawBackings();
            drawLoopRegion(batch, model, palette, size);
            drawGrid(batch, model, palette, size);

            const backgroundQuads = batch.count;
            const laneLabels = labelBindGroups.length;
            labelLimit = laneLabels + MAX_CLIP_LABELS;

            let waveformBins = 0;
            for (const row of getClipRows(model, dpr, h)) {
                for (const clip of row.clips) {
                    waveformBins += countVisibleWaveformBins(clip, model, w / dpr);
                }
            }
            const waveformBudget = Math.max(1, Math.floor(ceiling * WAVEFORM_SHARE));
            waveformBinStep = chooseWaveformBinStep(waveformBinStep, waveformBins, waveformBudget);

            const clips = createWebGpuClipPass({
                batch,
                model,
                palette,
                width: w,
                dpr,
                now: performance.now(),
                addLabel,
                binStep: waveformBinStep,
            });

            function drawClips(allowed: ContentQuads | null): ContentQuads {
                batch.rewind(backgroundQuads);
                labelBindGroups.length = laneLabels;
                textOffset = laneLabels * FLOATS_PER_TEXT_QUAD;
                const content = { used: { notes: 0, waveform: 0, hints: 0 }, allowed };
                for (const row of getClipRows(model, dpr, h)) {
                    for (const clip of row.clips) {
                        clips.drawClip(clip, row.color, row.muted, row.top, row.height, content);
                    }
                }
                return content.used;
            }

            const reservedQuads = countReservedQuads(model, size);
            const clipLimit = ceiling - reservedQuads;
            batch.limitTo(clipLimit);
            drawClips(null);
            if (batch.dropped) {
                // Past the ceiling: hold back room for everything that is kept, then hand the
                // rest to notes, waveforms and placeholder bars in that order.
                batch.countOnly();
                const wanted = drawClips(null);
                const kept = batch.count - backgroundQuads - wanted.notes - wanted.waveform - wanted.hints;
                const spare = Math.max(0, clipLimit - backgroundQuads - kept);
                const notes = Math.min(wanted.notes, spare);
                const waveform = Math.min(wanted.waveform, spare - notes);
                batch.limitTo(clipLimit);
                drawClips({ notes, waveform, hints: spare - notes - waveform });
            }

            const clipQuads = batch.count;
            const clipLabels = labelBindGroups.length;

            automation.drawEnvelopes(ceiling - reservedQuads - clipQuads);
            batch.limitTo(ceiling);
            labelLimit = MAX_LABELS;
            drawTakeLanes(batch, model, palette, size, addLabel);
            const overlayQuads = batch.count;
            drawPlayhead(batch, model, palette, size);

            // The batch grew while this frame was written. Frames that drew from the old buffer
            // are already submitted and this one is not yet encoded, so it can be destroyed.
            if (gpuBuf.size < batch.data.byteLength) {
                gpuBuf.destroy();
                gpuBuf = createRectBuffer();
            }

            // Upload vertex data
            device.queue.writeBuffer(gpuBuf, 0, batch.data, 0, batch.count * VERTICES_PER_QUAD * FLOATS_PER_VERTEX);
            if (labelBindGroups.length > 0) {
                device.queue.writeBuffer(textGpuBuf, 0, textCpuBuf, 0, labelBindGroups.length * FLOATS_PER_TEXT_QUAD);
            }

            // Record + submit
            const encoder = device.createCommandEncoder();
            const textureView = gpuContext!.getCurrentTexture().createView();
            const [red, green, blue, alpha] = palette.lane.rgba;
            const renderPass = encoder.beginRenderPass({
                colorAttachments: [
                    {
                        view: textureView,
                        clearValue: { r: red, g: green, b: blue, a: alpha },
                        loadOp: 'clear' as GPULoadOp,
                        storeOp: 'store' as GPUStoreOp,
                    },
                ],
            });

            function drawQuads(from: number, to: number): void {
                if (to <= from) {
                    return;
                }
                renderPass.setPipeline(pipeline);
                renderPass.setVertexBuffer(0, gpuBuf);
                renderPass.draw((to - from) * VERTICES_PER_QUAD, 1, from * VERTICES_PER_QUAD);
            }

            function drawLabels(from: number, to: number): void {
                if (to <= from) {
                    return;
                }
                renderPass.setPipeline(textPipeline);
                renderPass.setVertexBuffer(0, textGpuBuf);
                for (let index = from; index < to; index++) {
                    renderPass.setBindGroup(0, labelBindGroups[index]!);
                    renderPass.draw(VERTICES_PER_QUAD, 1, index * VERTICES_PER_QUAD);
                }
            }

            // Painter's order. The playhead comes after every label so no name covers it.
            drawQuads(0, backgroundQuads);
            drawLabels(0, laneLabels);
            drawQuads(backgroundQuads, clipQuads);
            drawLabels(laneLabels, clipLabels);
            drawQuads(clipQuads, overlayQuads);
            drawLabels(clipLabels, labelBindGroups.length);
            drawQuads(overlayQuads, batch.count);

            renderPass.end();
            device.queue.submit([encoder.finish()]);

            // Only now is it safe to destroy anything this frame's eviction
            // wanted gone: the command buffer referencing those textures has
            // been submitted, and the implementation keeps them alive until the
            // GPU is finished with it.
            labelCache.endFrame();
        }

        function resize(w: number, h: number): void {
            const dpr = window.devicePixelRatio || 1;
            const pw = Math.round(w * dpr);
            const ph = Math.round(h * dpr);
            if (pw <= 0 || ph <= 0) {
                return;
            }
            canvasW = pw;
            canvasH = ph;
            canvas.width = pw;
            canvas.height = ph;
            canvas.style.width = `${w}px`;
            canvas.style.height = `${h}px`;
            gpuContext!.configure({ device, format, alphaMode: 'premultiplied' });
        }

        function dispose(): void {
            labelCache.dispose();
            textGpuBuf.destroy();
            gpuBuf.destroy();
            device.destroy();
        }

        return { backend: 'webgpu', render, resize, dispose };
    } catch {
        return null;
    }
}
