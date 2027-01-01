import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../models/TimelineRenderModel';
import { getRenderedTrackExtent, VARIATION_LANE_HEIGHT } from '../../models/TimelineTrackExtent';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { thinMarkPixels } from './clipAppearance';
import { getClipLabelFont } from './clipLabel';
import { getPlayheadShape } from './playheadShape';
import { getTimelineGridLines, gridLineLeft, gridLinePixels } from './timelineGrid';
import { type TimelinePalette } from './timelinePalette';
import {
    EMPTY_TRACK_HINT,
    findEmptyHintTrackId,
    drawOrderClips,
    type RowGround,
    trackRowGround,
    VARIATION_ROW_GROUND,
    type TakeNameBox,
} from './timelineRows';
import { type AddTimelineLabel, type FrameSize } from './webGpuClipPassTypes';
import { type QuadBatch, VERTICES_PER_QUAD } from './webGpuQuadBatch';
import { countTakeQuads, type LaidTakeLane, type TakeNamesByTrack } from './webGpuTakeLanes';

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

type DrawRowsInput = {
    batch: QuadBatch;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    size: FrameSize;
    addLabel: AddTimelineLabel;
};

/** Row backgrounds, row lines and the names that belong to a lane rather than a clip. */
function drawRows({ batch, model, palette, size, addLabel }: DrawRowsInput): void {
    const { width, height, dpr } = size;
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
                font: getClipLabelFont(),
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
                font: getClipLabelFont(),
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
        const glowShare = glow[index];
        if (glowShare === undefined) {
            continue;
        }
        column(x - index - 1, 1, glowShare);
        column(x + thickness + index, 1, glowShare);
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
type TexturedQuad = {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    width: number;
    height: number;
};

function pushTexturedQuad(buffer: Float32Array, offset: number, quad: TexturedQuad): number {
    const { x1, y1, x2, y2, width, height } = quad;
    const nx1 = (x1 / width) * 2 - 1;
    const nx2 = (x2 / width) * 2 - 1;
    const ny1 = 1 - (y1 / height) * 2;
    const ny2 = 1 - (y2 / height) * 2;

    // prettier-ignore
    const verts: number[] = [
        nx1, ny1, 0, 0,
        nx2, ny1, 1, 0,
        nx1, ny2, 0, 1,
        nx2, ny1, 1, 0,
        nx2, ny2, 1, 1,
        nx1, ny2, 0, 1,
    ];
    buffer.set(verts, offset);
    return offset + FLOATS_PER_TEXT_QUAD;
}

export const webGpuTimelinePass = {
    INITIAL_QUADS,
    MAX_QUADS,
    WAVEFORM_SHARE,
    FLOATS_PER_TEXT_VERTEX,
    FLOATS_PER_TEXT_QUAD,
    MAX_LANE_LABELS,
    MAX_CLIP_LABELS,
    MAX_LABELS,
    getClipRows,
    drawRows,
    drawGrid,
    countReservedQuads,
    forEachPlayheadColumn,
    drawPlayhead,
    pushTexturedQuad,
};
