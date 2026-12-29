/** The take lanes of the WebGPU renderer: laid out, their names placed, then drawn. */

import { type TakeLane } from '../../models/TakeLane';
import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';
import { getRenderedTrackTops } from '../../models/TimelineTrackExtent';
import { takeLaneStore } from '../../stores/takeLaneStore';

import { clipColor } from './clipAppearance';
import { CLIP_LABEL_FONT } from './clipLabel';
import { type ClipLabelTexture } from './createClipLabelTextureCache';
import { type TimelinePalette } from './timelinePalette';
import {
    COMP_REGION_ALPHA,
    TAKE_NAME_INK,
    type DeviceView,
    drawOrderClips,
    drawnClipLeft,
    drawnClipRight,
    getRowStacking,
    type TakeBox,
    takeBox,
    takeLinePixels,
    type TakeNameBox,
    takeNameBox,
    takeNameLayout,
    takeNameShows,
    takeRowHeight,
} from './timelineRows';
import { type FrameSize, type TimelineLabel } from './webGpuClipPassTypes';
import { type QuadBatch } from './webGpuQuadBatch';

/** The boxes behind the take names of each track's row, by track id. */
export type TakeNamesByTrack = ReadonlyMap<string, readonly TakeNameBox[]>;

/** A take's fill, the strip under it and its four lines. */
const TAKE_QUADS = 6;

/** A take's name with the raster it was given, which is both measured and drawn. */
export type TakeName = { label: TimelineLabel; texture: ClipLabelTexture };

type LaidTake = {
    take: TakeLane['takes'][number];
    clipStacks: readonly (readonly string[])[];
    box: TakeBox;
    /** Null when the take is not named. */
    name: TakeName | null;
};

export type AcquireLabel = (label: TimelineLabel) => ClipLabelTexture | null;

/** Where one clip of a row is drawn across, in device px, in the row's draw order. */
type DrawnClipSpan = { color: string; left: number; right: number };

function drawnClipSpans(clips: readonly ClipRenderModel[], view: DeviceView, trackColor: string): DrawnClipSpan[] {
    const stacking = getRowStacking(clips);
    return clips.map((clip, index) => ({
        color: clipColor(clip, trackColor),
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
        const stack = spans
            .filter((span) => span.left <= middle && middle < span.right)
            .map(({ color }) => color);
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

/** How far a label's ink reaches right of its pen, in CSS px: the raster starts left of it. */
export function inkWidth(texture: ClipLabelTexture, dpr: number): number {
    return (texture.widthDevicePx + texture.offsetXDevicePx) / dpr;
}

export type LaidTakeLane = {
    lane: TakeLane;
    trackColor: string;
    trackTop: number;
    trackBottom: number;
    takes: LaidTake[];
};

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
    return { text: take.name, font: CLIP_LABEL_FONT, fill, xCssPx, baselineYCssPx, maxWidthCssPx };
}

/** The take lanes whose track row is on the canvas, their takes and names placed. */
export function layOutTakeLanes(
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
        const spans = drawnClipSpans(drawOrderClips(track), view, track.color);
        const takes = lane.takes.map((take, index) => {
            const box = takeBox(take, view, row, index);
            const clipStacks = clipStacksUnder(spans, box.left, box.right);
            const label = takeNameShows(rowHeight) ? takeLabel(take, box, view, palette) : null;
            const texture = label ? acquire(label) : null;
            return { take, clipStacks, box, name: label && texture ? { label, texture } : null };
        });
        return [{ lane, trackColor: track.color, trackTop, trackBottom, takes }];
    });
}

/** The box behind every name that will be written. */
export function takeNameBoxes(takeLanes: readonly LaidTakeLane[], dpr: number): TakeNamesByTrack {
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

export function countTakeQuads(takeLanes: readonly LaidTakeLane[]): number {
    let quads = 0;
    for (const { lane } of takeLanes) {
        quads += lane.takes.length * TAKE_QUADS + lane.activeCompRegions.length;
    }
    return quads;
}

/** What the take lanes are drawn with. */
type TakePen = { batch: QuadBatch; palette: TimelinePalette; queueName: (name: TakeName) => void };

export function drawTakeLanes(
    { batch, palette, queueName }: TakePen,
    model: TimelineRenderModel,
    dpr: number,
    takeLanes: readonly LaidTakeLane[]
): void {
    const perBeat = model.pixelsPerBeat * dpr;

    for (const { lane, trackColor, trackTop, trackBottom, takes } of takeLanes) {
        for (const { take, clipStacks, box, name } of takes) {
            const { left, right, top, bottom, stripBottom } = box;
            const ink = palette.takeInk(trackColor, clipStacks, take.selected);
            const width = takeLinePixels(take.selected, dpr);
            // Border lines no thicker than the box, which keeps them inside it.
            const line = Math.min(width, bottom - top);

            batch.ink(ink.fill.rgba, ink.fillAlpha);
            batch.rect(left, top, right, bottom);
            if (stripBottom > bottom) {
                // Veiled as a take that is not chosen, whichever take stands over it.
                const veil = palette.takeInk(trackColor, clipStacks, false);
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
