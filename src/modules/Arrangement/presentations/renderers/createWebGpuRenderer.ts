import { type TimelineRenderer } from '../../models/RendererBackend';
import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../models/TimelineRenderModel';
import { getRenderedTrackExtent, VARIATION_LANE_HEIGHT } from '../../models/TimelineTrackExtent';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { thinMarkPixels } from './clipAppearance';
import { CLIP_LABEL_ASCENT_CSS_PX, CLIP_LABEL_FONT } from './clipLabel';
import { type ClipLabelTexture, createClipLabelTextureCache } from './createClipLabelTextureCache';
import { createWebGpuInlineAutomationPass } from './createWebGpuInlineAutomationPass';
import { getPlayheadShape } from './playheadShape';
import { getTimelineGridLines, gridLineLeft, gridLinePixels } from './timelineGrid';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';
import {
    EMPTY_TRACK_HINT,
    findEmptyHintTrackId,
    drawOrderClips,
    getRowStacking,
    type RowGround,
    trackRowGround,
    VARIATION_ROW_GROUND,
    type TakeNameBox,
} from './timelineRows';
import { chooseWaveformBinStep, countVisibleWaveformBins, createWebGpuClipPass } from './webGpuClipPass';
import { type AddTimelineLabel, type ContentQuads, type FrameSize, type TimelineLabel } from './webGpuClipPassTypes';
import {
    BYTES_PER_QUAD,
    createQuadBatch,
    FLOATS_PER_VERTEX,
    type QuadBatch,
    VERTICES_PER_QUAD,
} from './webGpuQuadBatch';
import {
    type AcquireLabel,
    countTakeQuads,
    drawTakeLanes,
    inkWidth,
    type LaidTakeLane,
    layOutTakeLanes,
    type TakeName,
    takeNameBoxes,
    type TakeNamesByTrack,
} from './webGpuTakeLanes';

type ClipRow = Pick<TrackRenderModel, 'color' | 'muted'> & {
    clips: readonly ClipRenderModel[];
    ground: RowGround;
    top: number;
    height: number;
    takeNames?: readonly TakeNameBox[];
};

function* getClipRows(
    model: TimelineRenderModel,
    { dpr, height: viewportHeight }: FrameSize,
    takeNames?: TakeNamesByTrack
): Generator<ClipRow> {
    let top = -model.scrollY * dpr;
    for (const track of model.tracks) {
        const height = track.height * dpr;
        const { color, muted } = track;
        if (top + height > 0 && top < viewportHeight) {
            const ground = trackRowGround(track.kind);
            const clips = drawOrderClips(track);
            yield { top, height, color, muted, ground, clips, takeNames: takeNames?.get(track.id) };
        }
        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneHeight = VARIATION_LANE_HEIGHT * dpr;
            const laneTop = top + height + index * laneHeight;
            if (laneTop + laneHeight > 0 && laneTop < viewportHeight) {
                const ground = VARIATION_ROW_GROUND;
                yield { top: laneTop, height: laneHeight, color, muted, ground, clips: lane.clips };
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

// Floats per text vertex: xy (2) + uv (2) = 4
const FLOATS_PER_TEXT_VERTEX = 4;
const FLOATS_PER_TEXT_QUAD = VERTICES_PER_QUAD * FLOATS_PER_TEXT_VERTEX;
// One quad per visible label. Lane text has its own allowance, so it takes no name from a clip.
const MAX_LANE_LABELS = 128;
const MAX_CLIP_LABELS = 512;
const MAX_LABELS = MAX_LANE_LABELS + MAX_CLIP_LABELS;

/** Row backgrounds, row lines and the names that belong to a lane rather than a clip. */
function drawRows(
    batch: QuadBatch,
    model: TimelineRenderModel,
    palette: TimelinePalette,
    { width, height, dpr }: FrameSize,
    addLabel: AddTimelineLabel
): void {
    let top = -model.scrollY * dpr;
    const hintTrackId = findEmptyHintTrackId(model.tracks, takeLaneStore.value?.lanes ?? []);
    for (const track of model.tracks) {
        const rowHeight = track.height * dpr;
        const extent = getRenderedTrackExtent(track) * dpr;
        if (top + extent <= 0 || top >= height) {
            top += extent;
            continue;
        }
        const bottom = top + rowHeight;
        const topCss = top / dpr;
        const widthCss = width / dpr;

        batch.ink(palette[trackRowGround(track.kind)].rgba);
        batch.rect(0, top, width, bottom);
        batch.ink(palette.rowLine.rgba);
        batch.rect(0, bottom - thinMarkPixels(dpr), width, bottom);

        if (track.id === hintTrackId) {
            addLabel({
                text: EMPTY_TRACK_HINT,
                font: CLIP_LABEL_FONT,
                fill: palette.textTertiary.css,
                xCssPx: 8,
                baselineYCssPx: topCss + track.height / 2 + 4,
                maxWidthCssPx: widthCss - 16,
            });
        }

        for (const [index, lane] of (track.variationLanes ?? []).entries()) {
            const laneTop = bottom + index * VARIATION_LANE_HEIGHT * dpr;
            const laneBottom = laneTop + VARIATION_LANE_HEIGHT * dpr;
            batch.ink(palette[VARIATION_ROW_GROUND].rgba);
            batch.rect(0, laneTop, width, laneBottom);
            batch.ink(palette.rowLine.rgba);
            batch.rect(0, laneBottom - thinMarkPixels(dpr), width, laneBottom);
            addLabel({
                text: lane.name,
                font: CLIP_LABEL_FONT,
                fill: palette.textTertiary.css,
                xCssPx: 4,
                baselineYCssPx: laneTop / dpr + 16,
                maxWidthCssPx: widthCss - 8,
            });
        }
        top += extent;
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
    const thickness = gridLinePixels(dpr);
    for (const line of getTimelineGridLines(viewportStartBeat, toBeat, pixelsPerBeat)) {
        const x = gridLineLeft(line.beat, model, dpr);
        if (x < 0 || x > width) {
            continue;
        }
        const ink = line.strong ? palette.gridBar : palette.gridBeat;
        batch.ink(ink.rgba);
        batch.rect(x, 0, x + thickness, height);
    }
}

/** Quads the take lanes and playhead need, held back from the clips and envelopes before them. */
function countReservedQuads(model: TimelineRenderModel, size: FrameSize, takeLanes: readonly LaidTakeLane[]): number {
    let quads = 0;
    forEachPlayheadColumn(model, size, () => {
        quads++;
    });
    return quads + countTakeQuads(takeLanes);
}

/**
 * The playhead's columns that fall on the canvas, the glow's first so the line lies over them.
 * `glowShare` is null for the line.
 */
function forEachPlayheadColumn(
    model: TimelineRenderModel,
    { width, dpr }: FrameSize,
    visit: (left: number, columnWidth: number, glowShare: number | null) => void
): void {
    const x = Math.round((model.playheadPosition - model.viewportStartBeat) * model.pixelsPerBeat * dpr);
    const { thickness, glow } = getPlayheadShape(dpr);
    const column = (left: number, columnWidth: number, glowShare: number | null): void => {
        if (left + columnWidth > 0 && left < width) {
            visit(left, columnWidth, glowShare);
        }
    };

    for (let index = 0; index < glow.length; index++) {
        column(x - index - 1, 1, glow[index]!);
        column(x + thickness + index, 1, glow[index]!);
    }
    column(x, thickness, null);
}

/** The line and its glow in screen space. */
function drawPlayhead(batch: QuadBatch, model: TimelineRenderModel, palette: TimelinePalette, size: FrameSize): void {
    forEachPlayheadColumn(model, size, (left, columnWidth, glowShare) => {
        const ink = glowShare === null ? palette.playhead : palette.playheadGlow;
        batch.ink(ink.rgba, glowShare ?? 1);
        batch.rect(left, 0, left + columnWidth, size.height);
    });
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

export type WebGpuRendererOptions = {
    onDeviceLost?: () => void;
    onContextLocked?: () => void;
};

// ─── Main factory ─────────────────────────────────────────────────────────────
export async function createWebGpuRenderer(
    canvas: HTMLCanvasElement,
    options?: WebGpuRendererOptions
): Promise<TimelineRenderer | null> {
    if (!navigator.gpu) {
        return null;
    }

    let device: GPUDevice | null = null;
    try {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
            return null;
        }

        const activeDevice = await adapter.requestDevice();
        device = activeDevice;
        const gpuContext = canvas.getContext('webgpu');
        if (!gpuContext) {
            activeDevice.destroy();
            device = null;
            return null;
        }
        options?.onContextLocked?.();

        const format = navigator.gpu.getPreferredCanvasFormat();
        gpuContext.configure({ device: activeDevice, format, alphaMode: 'premultiplied' });

        // ─── Shader & pipeline ────────────────────────────────────────────
        const shaderModule = activeDevice.createShaderModule({ code: WGSL_SHADER });

        const pipeline = activeDevice.createRenderPipeline({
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
        // WebGPU draws no text of its own; labels are rasterised to a hidden
        // canvas's 2D context, uploaded as textures and composited here
        // as one quad each. Alpha is premultiplied by the upload, so the source
        // factor is `one` rather than `src-alpha`.
        const textShaderModule = activeDevice.createShaderModule({ code: WGSL_TEXT_SHADER });
        const textPipeline = activeDevice.createRenderPipeline({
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

        const labelSampler = activeDevice.createSampler({ magFilter: 'linear', minFilter: 'linear' });
        const labelCache = createClipLabelTextureCache({
            device: activeDevice,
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
        const ceiling = Math.min(MAX_QUADS, Math.floor(activeDevice.limits.maxBufferSize / BYTES_PER_QUAD));
        const batch = createQuadBatch(INITIAL_QUADS, ceiling);

        function createRectBuffer(): GPUBuffer {
            return activeDevice.createBuffer({
                size: batch.data.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
            });
        }
        let gpuBuf = createRectBuffer();
        let waveformBinStep = 1;

        const textCpuBuf = new Float32Array(MAX_LABELS * FLOATS_PER_TEXT_QUAD);
        const textGpuBuf = activeDevice.createBuffer({
            size: MAX_LABELS * FLOATS_PER_TEXT_QUAD * 4,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });

        let canvasW = canvas.width;
        let canvasH = canvas.height;
        let disposed = false;
        let lost = false;

        const watchDeviceLoss = async (): Promise<void> => {
            try {
                const info = await activeDevice.lost;
                lost = true;
                if (!disposed && info.reason !== 'destroyed') {
                    options?.onDeviceLost?.();
                }
            } catch {
                lost = true;
                if (!disposed) {
                    options?.onDeviceLost?.();
                }
            }
        };
        void watchDeviceLoss();

        // ─── Per-frame render ─────────────────────────────────────────────
        function render(model: TimelineRenderModel): void {
            if (disposed || lost) {
                return;
            }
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

            /** Write the quad of a raster already acquired, its pen at `at` in CSS px. */
            const queueLabel = (label: ClipLabelTexture, at: TimelineLabel): void => {
                if (labelBindGroups.length >= labelLimit) {
                    return;
                }
                const { xCssPx, baselineYCssPx } = at;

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

            const acquireLabel: AcquireLabel = (input) => labelCache.acquire({ ...input, dpr });

            const addLabel: AddTimelineLabel = (input) => {
                if (labelBindGroups.length >= labelLimit) {
                    return 0;
                }
                const label = acquireLabel(input);
                if (!label) {
                    return 0;
                }
                queueLabel(label, input);
                return inkWidth(label, dpr);
            };

            // Acquired before the clips, whose content thins behind the take names.
            const takeLanes = layOutTakeLanes(model, palette, size, acquireLabel);
            const takeNames = takeNameBoxes(takeLanes, dpr);

            const automation = createWebGpuInlineAutomationPass(model, size, batch, palette);
            drawRows(batch, model, palette, size, addLabel);
            let rowTop = -model.scrollY * dpr;
            for (const track of model.tracks) {
                automation.collectTrackRows(track, rowTop);
                rowTop += getRenderedTrackExtent(track) * dpr;
            }
            automation.drawBackings();
            drawGrid(batch, model, palette, size);

            const backgroundQuads = batch.count;
            const laneLabels = labelBindGroups.length;
            labelLimit = laneLabels + MAX_CLIP_LABELS;

            let waveformBins = 0;
            for (const row of getClipRows(model, size)) {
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
                view: { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr },
                now: performance.now(),
                addLabel,
                binStep: waveformBinStep,
            });

            function drawClips(allowed: ContentQuads | null): ContentQuads {
                batch.rewind(backgroundQuads);
                labelBindGroups.length = laneLabels;
                textOffset = laneLabels * FLOATS_PER_TEXT_QUAD;
                const content = { used: { notes: 0, waveform: 0, hints: 0 }, allowed };
                for (const row of getClipRows(model, size, takeNames)) {
                    const stacking = getRowStacking(row.clips);
                    for (let index = 0; index < row.clips.length; index++) {
                        const clip = row.clips[index]!;
                        clips.drawClip(clip, row, content, stacking?.[index]);
                    }
                }
                return content.used;
            }

            const reservedQuads = countReservedQuads(model, size, takeLanes);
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
            const queueName = ({ texture, label }: TakeName): void => queueLabel(texture, label);
            drawTakeLanes({ batch, palette, queueName }, model, dpr, takeLanes);
            const overlayQuads = batch.count;
            drawPlayhead(batch, model, palette, size);

            // The batch grew while this frame was written. Frames that drew from the old buffer
            // are already submitted and this one is not yet encoded, so it can be destroyed.
            if (gpuBuf.size < batch.data.byteLength) {
                gpuBuf.destroy();
                gpuBuf = createRectBuffer();
            }

            // Upload vertex data
            activeDevice.queue.writeBuffer(
                gpuBuf,
                0,
                batch.data,
                0,
                batch.count * VERTICES_PER_QUAD * FLOATS_PER_VERTEX
            );
            if (labelBindGroups.length > 0) {
                activeDevice.queue.writeBuffer(
                    textGpuBuf,
                    0,
                    textCpuBuf,
                    0,
                    labelBindGroups.length * FLOATS_PER_TEXT_QUAD
                );
            }

            // Record + submit
            const encoder = activeDevice.createCommandEncoder();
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
            activeDevice.queue.submit([encoder.finish()]);

            // Only now is it safe to destroy anything this frame's eviction
            // wanted gone: the command buffer referencing those textures has
            // been submitted, and the implementation keeps them alive until the
            // GPU is finished with it.
            labelCache.endFrame();
        }

        function resize(w: number, h: number): void {
            if (disposed || lost) {
                return;
            }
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
            gpuContext!.configure({ device: activeDevice, format, alphaMode: 'premultiplied' });
        }

        function dispose(): void {
            if (disposed) {
                return;
            }
            disposed = true;
            labelCache.dispose();
            textGpuBuf.destroy();
            gpuBuf.destroy();
            activeDevice.destroy();
        }

        return { backend: 'webgpu', render, resize, dispose };
    } catch {
        device?.destroy();
        return null;
    }
}
