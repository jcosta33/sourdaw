import { type TimelineRenderer } from '../../models/RendererBackend';
import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../models/TimelineRenderModel';
import { getRenderedTrackExtent, getRenderedTrackTops, VARIATION_LANE_HEIGHT } from '../../models/TimelineTrackExtent';
import { type TakeLane } from '../../models/TakeLane';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { thinMarkPixels } from './clipAppearance';
import { CLIP_LABEL_ASCENT_CSS_PX, WEBGPU_LABEL_FONT } from './clipLabel';
import { type ClipLabelTexture, createClipLabelTextureCache } from './createClipLabelTextureCache';
import { createWebGpuInlineAutomationPass } from './createWebGpuInlineAutomationPass';
import { getPlayheadShape } from './playheadShape';
import { getTimelineGridLines, gridLineLeft, gridLinePixels } from './timelineGrid';
import { readTimelinePalette, type TimelinePalette } from './timelinePalette';
import {
    COMP_REGION_ALPHA,
    EMPTY_TRACK_HINT,
    findEmptyHintTrackId,
    drawOrderClips,
    getRowStacking,
    TAKE_NAME_INK,
    type RowGround,
    trackRowGround,
    VARIATION_ROW_GROUND,
    type DeviceView,
    type TakeBox,
    takeBox,
    takeLinePixels,
    type TakeNameBox,
    takeNameBox,
    takeNameLayout,
    takeNameShows,
    takeRowHeight,
} from './timelineRows';
import { chooseWaveformBinStep, countVisibleWaveformBins, createWebGpuClipPass } from './webGpuClipPass';
import { type AddTimelineLabel, type ContentQuads, type TimelineLabel } from './webGpuClipPassTypes';
import {
    BYTES_PER_QUAD,
    createQuadBatch,
    FLOATS_PER_VERTEX,
    type QuadBatch,
    VERTICES_PER_QUAD,
} from './webGpuQuadBatch';

type ClipRow = Pick<TrackRenderModel, 'color' | 'muted'> & {
    clips: readonly ClipRenderModel[];
    ground: RowGround;
    top: number;
    height: number;
    takeNames?: readonly TakeNameBox[];
};

/** The boxes behind the take names of each track's row, by track id. */
type TakeNamesByTrack = ReadonlyMap<string, readonly TakeNameBox[]>;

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
/** A take's fill, the strip under it and its four lines. */
const TAKE_QUADS = 6;

// Floats per text vertex: xy (2) + uv (2) = 4
const FLOATS_PER_TEXT_VERTEX = 4;
const FLOATS_PER_TEXT_QUAD = VERTICES_PER_QUAD * FLOATS_PER_TEXT_VERTEX;
// One quad per visible label. Lane text has its own allowance, so it takes no name from a clip.
const MAX_LANE_LABELS = 128;
const MAX_CLIP_LABELS = 512;
const MAX_LABELS = MAX_LANE_LABELS + MAX_CLIP_LABELS;

type FrameSize = { width: number; height: number; dpr: number };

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
                font: WEBGPU_LABEL_FONT,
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
                font: WEBGPU_LABEL_FONT,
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

/** A take's name with the raster it was given, which is both measured and drawn. */
type TakeName = { label: TimelineLabel; texture: ClipLabelTexture };

type LaidTake = {
    take: TakeLane['takes'][number];
    box: TakeBox;
    /** Null when the take is not named. */
    name: TakeName | null;
};

type AcquireLabel = (label: TimelineLabel) => ClipLabelTexture | null;

/** How far a label's ink reaches right of its pen, in CSS px: the raster starts left of it. */
function inkWidth(texture: ClipLabelTexture, dpr: number): number {
    return (texture.widthDevicePx + texture.offsetXDevicePx) / dpr;
}

type LaidTakeLane = { lane: TakeLane; trackColor: string; trackTop: number; trackBottom: number; takes: LaidTake[] };

function takeLabel(
    take: TakeLane['takes'][number],
    box: TakeNameBox,
    view: DeviceView,
    palette: TimelinePalette
): TimelineLabel | null {
    const { visible, xCssPx, baselineYCssPx, maxWidthCssPx } = takeNameLayout(take, box, view);
    if (!visible) {
        return null;
    }
    const fill = palette[TAKE_NAME_INK].css;
    return { text: take.name, font: WEBGPU_LABEL_FONT, fill, xCssPx, baselineYCssPx, maxWidthCssPx };
}

/** The take lanes whose track row is on the canvas, their takes and names placed. */
function layOutTakeLanes(
    model: TimelineRenderModel,
    palette: TimelinePalette,
    size: FrameSize,
    acquire: AcquireLabel
): LaidTakeLane[] {
    const takeState = takeLaneStore.value;
    if (!takeState || takeState.lanes.length === 0) {
        return [];
    }
    const { height, dpr } = size;
    const tops = getRenderedTrackTops(model.tracks);
    const view = { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr };

    return takeState.lanes.flatMap((lane) => {
        const trackIndex = model.tracks.findIndex((track) => track.id === lane.trackId);
        const track = model.tracks[trackIndex];
        const rowTop = tops[trackIndex];
        if (!track || rowTop === undefined) {
            return [];
        }
        const trackTop = (rowTop - model.scrollY) * dpr;
        const trackBottom = trackTop + track.height * dpr;
        if (trackBottom <= 0 || trackTop >= height) {
            return [];
        }
        const rowHeight = takeRowHeight(track.height, lane.takes.length);
        const row = { laneBottom: trackBottom, rowHeight };
        const takes = lane.takes.map((take, index) => {
            const box = takeBox(take, view, row, index);
            const label = takeNameShows(rowHeight) ? takeLabel(take, box, view, palette) : null;
            const texture = label ? acquire(label) : null;
            return { take, box, name: label && texture ? { label, texture } : null };
        });
        return [{ lane, trackColor: track.color, trackTop, trackBottom, takes }];
    });
}

/** The box behind every name that will be written. */
function takeNameBoxes(takeLanes: readonly LaidTakeLane[], dpr: number): TakeNamesByTrack {
    const byTrack = new Map<string, TakeNameBox[]>();
    for (const { lane, takes } of takeLanes) {
        for (const { box, name } of takes) {
            const textWidth = name ? inkWidth(name.texture, dpr) : 0;
            if (name && textWidth > 0) {
                const boxes = byTrack.get(lane.trackId) ?? [];
                boxes.push(takeNameBox(box, dpr, name.label.xCssPx + textWidth, dpr));
                byTrack.set(lane.trackId, boxes);
            }
        }
    }
    for (const boxes of byTrack.values()) {
        boxes.sort((one, other) => one.top - other.top);
    }
    return byTrack;
}

/** Quads the take lanes and playhead need, held back from the clips and envelopes before them. */
function countReservedQuads(model: TimelineRenderModel, size: FrameSize, takeLanes: readonly LaidTakeLane[]): number {
    let quads = 0;
    forEachPlayheadColumn(model, size, () => {
        quads++;
    });
    for (const { lane } of takeLanes) {
        quads += lane.takes.length * TAKE_QUADS + lane.activeCompRegions.length;
    }
    return quads;
}

/** What the take lanes are drawn with. */
type TakePen = { batch: QuadBatch; palette: TimelinePalette; queueName: (name: TakeName) => void };

function drawTakeLanes(
    { batch, palette, queueName }: TakePen,
    model: TimelineRenderModel,
    dpr: number,
    takeLanes: readonly LaidTakeLane[]
): void {
    const perBeat = model.pixelsPerBeat * dpr;

    for (const { lane, trackColor, trackTop, trackBottom, takes } of takeLanes) {
        for (const { take, box, name } of takes) {
            const { left, right, top, bottom, stripBottom } = box;
            const ink = palette.takeInk(trackColor, take.selected);
            const width = takeLinePixels(take.selected, dpr);
            // Border lines no thicker than the box, which keeps them inside it.
            const line = Math.min(width, bottom - top);

            batch.ink(ink.fill.rgba, ink.fillAlpha);
            batch.rect(left, top, right, bottom);
            if (stripBottom > bottom) {
                // Veiled as a take that is not chosen, whichever take stands over it.
                const veil = palette.takeInk(trackColor, false);
                batch.ink(veil.fill.rgba, veil.fillAlpha);
                batch.rect(left, bottom, right, stripBottom);
            }
            batch.ink(ink.line.rgba);
            // A take no wider than its line, as one being recorded is, is one line from its start.
            const wide = right - left > width;
            if (wide) {
                batch.rect(left, top, right, top + line);
                batch.rect(left, bottom - line, right, bottom);
            }
            batch.rect(left, top, left + width, bottom);
            if (wide) {
                batch.rect(right - width, top, right, bottom);
            }
            if (name) {
                queueName(name);
            }
        }

        for (const region of lane.activeCompRegions) {
            const left = (region.startBeat - model.viewportStartBeat) * perBeat;
            const right = (region.endBeat - model.viewportStartBeat) * perBeat;
            batch.ink(palette.comp.rgba, COMP_REGION_ALPHA);
            batch.rect(left, trackTop, right, trackBottom);
        }
    }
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

/** The line and its glow only: the ruler above draws the head. */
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
