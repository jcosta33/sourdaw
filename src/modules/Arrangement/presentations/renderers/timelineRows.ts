/** Row facts both timeline renderers draw from. */

import { isMidiFrameDrawable, resolveMidiClipFrame } from '../../models/InlineMidiGeometry';
import { type TakeLane } from '../../models/TakeLane';
import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../models/TimelineRenderModel';
import { getTrackEligibility } from '../../stores/trackEligibility';

import { CLIP_GAP_CSS_PX, NAME_VEIL_PAD_CSS_PX } from './clipAppearance';
import {
    CLIP_LABEL_BASELINE_CSS_PX,
    CLIP_LABEL_DESCENT_CSS_PX,
    CLIP_LABEL_INSET_CSS_PX,
    type ClipLabelLayout,
    computeClipLabelLayout,
} from './clipLabel';

export const EMPTY_TRACK_HINT = 'Drop audio/MIDI here or use Draw tool';

/**
 * The one row that carries the empty-track hint: the first empty one in project order whose clips
 * play, with no takes drawn on it. A clip drawn on a bus or folder row is never heard, so the hint
 * would mislead there.
 */
export function findEmptyHintTrackId(
    tracks: readonly TrackRenderModel[],
    takeLanes: readonly TakeLane[]
): string | null {
    const track = tracks.find(
        (candidate) =>
            candidate.clips.length === 0 &&
            getTrackEligibility(candidate.kind).rendersTrackContent &&
            !takeLanes.some((lane) => lane.trackId === candidate.id && lane.takes.length > 0)
    );
    return track?.id ?? null;
}

const TAKE_ROW_HEIGHT = 16;
/** The space takes leave above the foot of their lane. */
export const TAKE_FOOT_GAP = 2;
/** The shortest take row that still holds its name. */
const MIN_NAMED_TAKE_ROW_HEIGHT = 14;
/** Where the band of a clip's name ends, down from the top of its row. */
const CLIP_NAME_BAND_BOTTOM = CLIP_LABEL_BASELINE_CSS_PX + CLIP_LABEL_DESCENT_CSS_PX;
/** The least height takes get, even where it reaches into that band. */
const MIN_TAKE_SHARE = 6;

/**
 * The height of each of a lane's take rows: the takes share what lies under the clip name's band, a
 * full row each at most. A lane too low to leave them 6 px gives them its lowest 6 px.
 */
export function takeRowHeight(laneHeight: number, takeCount: number): number {
    const share = Math.max(MIN_TAKE_SHARE, laneHeight - TAKE_FOOT_GAP - CLIP_NAME_BAND_BOTTOM);
    return Math.min(TAKE_ROW_HEIGHT, share / takeCount);
}

export function takeNameShows(rowHeight: number): boolean {
    return rowHeight >= MIN_NAMED_TAKE_ROW_HEIGHT;
}

/** The height of the box in a take row: a pixel under it, or half of a row too thin to spare one. */
export function takeBoxHeight(rowHeight: number): number {
    return Math.max(rowHeight - 1, rowHeight / 2);
}

/** `laneBottom` is in device px, `rowHeight` in CSS px. */
type TakeRowBounds = { laneBottom: number; rowHeight: number };

function takeTop({ laneBottom, rowHeight }: TakeRowBounds, dpr: number, index: number): number {
    return Math.round(laneBottom - (rowHeight * (index + 1) + TAKE_FOOT_GAP) * dpr);
}

/** A take's box in device px, and where the strip under it ends. */
export type TakeBox = { left: number; right: number; top: number; bottom: number; stripBottom: number };

/**
 * The box of take `index`, counted up from the foot of its lane, on whole device pixels so that a
 * hairline outline stays sharp. Across, it lies where a clip over the same beats does, so it too is
 * never under 1 CSS px wide.
 *
 * The strip under it runs from `bottom` to `stripBottom`, the top of the next take row down, so that
 * no clip content shows unveiled between two takes. It is empty under take 0, and where the rows
 * leave no whole pixel between them.
 */
export function takeBox(take: BeatSpan, view: DeviceView, bounds: TakeRowBounds, index: number): TakeBox {
    const top = takeTop(bounds, view.dpr, index);
    const bottom = top + Math.max(1, Math.round(takeBoxHeight(bounds.rowHeight) * view.dpr));
    return {
        left: drawnClipLeft(take.startBeat, view),
        right: drawnClipRight(take, view, false),
        top,
        bottom,
        stripBottom: index === 0 ? bottom : Math.max(bottom, takeTop(bounds, view.dpr, index - 1)),
    };
}

/** A take name's baseline, down from the top of its box. */
const TAKE_NAME_BASELINE_CSS_PX = 12;
/** 1 CSS px bottom outline plus 2 CSS px descender clearance inside the smallest named take box. */
const TAKE_NAME_DESCENT_CLEARANCE_CSS_PX = 3;

/** The box behind a take's name, which the content under it is thinned in. */
export type TakeNameBox = { left: number; right: number; top: number; bottom: number };

/**
 * Where a take's name stands, in CSS px: as far into its box as a clip's name stands into its clip,
 * in the room a clip over the same beats gives its name.
 */
export function takeNameLayout(take: BeatSpan, box: TakeNameBox, view: DeviceView): ClipLabelLayout {
    const boxHeightCssPx = (box.bottom - box.top) / view.dpr;
    const baselineFromTop = Math.min(TAKE_NAME_BASELINE_CSS_PX, boxHeightCssPx - TAKE_NAME_DESCENT_CLEARANCE_CSS_PX);
    return computeClipLabelLayout({
        clipXCssPx: box.left / view.dpr,
        clipWidthCssPx: clipNameRoom(take, undefined, view, CLIP_LABEL_INSET_CSS_PX),
        trackYCssPx: box.top / view.dpr + baselineFromTop - CLIP_LABEL_BASELINE_CSS_PX,
    });
}

/** The horizontal device-pixel ink extent of a rendered take label. */
export function takeLabelInkSpan(
    xCssPx: number,
    metrics: Pick<TextMetrics, 'width' | 'actualBoundingBoxLeft' | 'actualBoundingBoxRight'>,
    dpr: number
): { left: number; right: number } {
    const reported = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
    const inkLeft = Math.max(0, reported(metrics.actualBoundingBoxLeft, 0));
    const inkRight = Math.max(metrics.width, reported(metrics.actualBoundingBoxRight, metrics.width));
    const origin = Math.round(xCssPx * dpr);
    return { left: origin - Math.ceil(inkLeft * dpr), right: origin + Math.ceil(inkRight * dpr) };
}

/**
 * The backing rectangle behind a take's name, clamped strictly inside the take box's outline so
 * shielding never overwrites the border or spills into adjacent takes.
 */
export function takeLabelBackingBox(
    box: TakeNameBox,
    line: number,
    labelX: { left: number; right: number },
    dpr: number
): TakeNameBox | null {
    const innerLeft = box.left + line;
    const innerRight = box.right - line;
    const innerTop = box.top + line;
    const innerBottom = box.bottom - line;
    if (innerRight <= innerLeft || innerBottom <= innerTop) {
        return null;
    }
    const pad = Math.round(NAME_VEIL_PAD_CSS_PX * dpr);
    const left = Math.max(innerLeft, labelX.left - pad);
    const right = Math.min(innerRight, labelX.right + pad);
    if (right <= left) {
        return null;
    }
    return { left, right, top: innerTop, bottom: innerBottom };
}

function isInlineMidiContent(clip: ClipRenderModel): boolean {
    return clip.type === 'midi' && clip.isInlineEditing === true && !clip.generating && clip.endBeat > clip.startBeat;
}

export function hasInlineMidiContent(track: TrackRenderModel): boolean {
    return drawOrderClips(track).some(isInlineMidiContent);
}

/** Whether any drawable inline-edited MIDI clip frame overlaps the take label's backing box. */
export function inlineMidiUnderTakeLabel(
    track: TrackRenderModel,
    label: TakeNameBox,
    trackTop: number,
    view: DeviceView
): boolean {
    const perBeat = view.pixelsPerBeat * view.dpr;
    for (const clip of drawOrderClips(track)) {
        if (!isInlineMidiContent(clip)) {
            continue;
        }
        const left = (clip.startBeat - view.viewportStartBeat) * perBeat;
        const width = (clip.endBeat - clip.startBeat) * perBeat;
        if (left >= label.right || left + width <= label.left) {
            continue;
        }
        const frame = resolveMidiClipFrame(true, left, width, trackTop, track.height * view.dpr, view.dpr);
        if (
            isMidiFrameDrawable(frame, view.dpr) &&
            frame.contentTop < label.bottom &&
            frame.contentTop + frame.contentHeight > label.top
        ) {
            return true;
        }
    }
    return false;
}

/**
 * From the left of a take's box to just past its name, whose glyphs end at `nameEnd` CSS px. The
 * take's box is in device px, and the answer in the unit `pxScale` sizes one CSS px in.
 */
export function takeNameBox(box: TakeNameBox, dpr: number, nameEnd: number, pxScale: number): TakeNameBox {
    return {
        left: (box.left / dpr) * pxScale,
        right: (nameEnd + NAME_VEIL_PAD_CSS_PX) * pxScale,
        top: (box.top / dpr) * pxScale,
        bottom: (box.bottom / dpr) * pxScale,
    };
}

/** How wide the solid outline of a take is. */
const TAKE_LINE_CSS_PX = { selected: 1, unselected: 0.5 };
/** Secondary ink is under 4.5:1 on a take over a light clip. */
export const TAKE_NAME_INK = 'textPrimary';
export const COMP_REGION_ALPHA = 0.12;

/** The width of a take's outline, in device px. */
export function takeLinePixels(selected: boolean, dpr: number): number {
    return Math.max(1, TAKE_LINE_CSS_PX[selected ? 'selected' : 'unselected'] * dpr);
}

export const AUTOMATION_LINE_CSS_PX = 2;

/** The palette ink a clip row is filled with, which also cuts a covering clip from the one under it. */
export type RowGround = 'lane' | 'folderLane' | 'folderRow';

export const VARIATION_ROW_GROUND: RowGround = 'folderRow';

export function trackRowGround(kind: TrackRenderModel['kind']): RowGround {
    return kind === 'folder' ? 'folderLane' : 'lane';
}

/** A clip narrower than this takes no cut down its left side, which would leave nothing of it. */
const MIN_LEFT_CUT_CLIP_CSS_PX = 2;
/** A clip narrower than this takes no cut down its right side. */
const MIN_RIGHT_CUT_CLIP_CSS_PX = 4;

/** Beats that differ by less than this are one beat. */
const SAME_BEAT = 1e-9;
/** Keeps a position that is meant to lie on a half pixel from rounding either way with float noise. */
const PIXEL_NOISE = 1e-6;

export type BeatSpan = { startBeat: number; endBeat: number };

/** How a clip lies among the others of its row, which are drawn in the order of the row's array. */
export type ClipStacking = {
    /** Where it covers an earlier-drawn clip, in order and apart. */
    covers: readonly BeatSpan[];
    /** Where a later-drawn clip covers it, in order and apart. */
    coveredBy: readonly BeatSpan[];
    /** Another clip of the row reaches past its end, so no gap belongs there. */
    endCovered: boolean;
    /** It lies on an earlier-drawn clip that reaches past its end. */
    endOverEarlier: boolean;
};

type ClipPile = { covers: BeatSpan[]; coveredBy: BeatSpan[]; endCovered: boolean; endOverEarlier: boolean };

/** By a row's clips in drawing order; a clip that meets no other has none. */
export type RowStacking = readonly (ClipStacking | undefined)[];

const stackings = new WeakMap<readonly ClipRenderModel[], RowStacking | null>();

function meet(one: BeatSpan, other: BeatSpan): boolean {
    return Math.min(one.endBeat, other.endBeat) - Math.max(one.startBeat, other.startBeat) > SAME_BEAT;
}

/**
 * Whether no two clips overlap, told without allocating for a row stored in time order, or in that
 * order but for its last clip, where a dragged or recording one stands.
 */
function isFlatInOrder(clips: readonly ClipRenderModel[]): boolean {
    const last = clips.at(-1);
    let lastStart = Number.NEGATIVE_INFINITY;
    let reached = Number.NEGATIVE_INFINITY;
    for (const clip of clips) {
        if (clip === last) {
            break;
        }
        if (clip.startBeat < lastStart || clip.startBeat < reached - SAME_BEAT || (last && meet(clip, last))) {
            return false;
        }
        lastStart = clip.startBeat;
        reached = Math.max(reached, clip.endBeat);
    }
    return true;
}

type PlacedClip = { clip: ClipRenderModel; index: number };

/** Drop from `reaching`, in place, the clips that end by `beat`. */
function keepReaching(reaching: PlacedClip[], beat: number): void {
    let kept = 0;
    for (const placed of reaching) {
        if (placed.clip.endBeat > beat + SAME_BEAT) {
            reaching[kept] = placed;
            kept++;
        }
    }
    reaching.length = kept;
}

/** Add a span that starts no earlier than any before it, joining one it overlaps or touches. */
function addSpan(spans: BeatSpan[], startBeat: number, endBeat: number): void {
    const last = spans.at(-1);
    if (last && startBeat <= last.endBeat + SAME_BEAT) {
        last.endBeat = Math.max(last.endBeat, endBeat);
        return;
    }
    spans.push({ startBeat, endBeat });
}

/** One sweep in time order, keeping the clips that still reach the one at hand. */
function stackRow(clips: readonly ClipRenderModel[]): RowStacking | null {
    const inTimeOrder = clips.map((clip, index) => ({ clip, index }));
    inTimeOrder.sort((one, other) => one.clip.startBeat - other.clip.startBeat);

    const piles = Array.from<ClipPile | undefined>({ length: clips.length });
    const pileOf = (index: number): ClipPile =>
        (piles[index] ??= { covers: [], coveredBy: [], endCovered: false, endOverEarlier: false });
    const reaching: PlacedClip[] = [];
    let stacked = false;

    for (const placed of inTimeOrder) {
        const { clip, index } = placed;
        keepReaching(reaching, clip.startBeat);
        for (const { clip: earlier, index: other } of reaching) {
            const end = Math.min(clip.endBeat, earlier.endBeat);
            if (end - clip.startBeat <= SAME_BEAT) {
                continue;
            }
            stacked = true;
            addSpan(pileOf(Math.max(index, other)).covers, clip.startBeat, end);
            addSpan(pileOf(Math.min(index, other)).coveredBy, clip.startBeat, end);
            if (earlier.endBeat > clip.endBeat + SAME_BEAT) {
                pileOf(index).endCovered = true;
                pileOf(index).endOverEarlier ||= index > other;
            }
            if (clip.endBeat > earlier.endBeat + SAME_BEAT) {
                pileOf(other).endCovered = true;
                pileOf(other).endOverEarlier ||= other > index;
            }
        }
        reaching.push(placed);
    }
    return stacked ? piles : null;
}

/** The clips of a track's row in the order both renderers draw and stack them. */
export function drawOrderClips({ clips, drawnClips }: TrackRenderModel): readonly ClipRenderModel[] {
    return drawnClips ?? clips;
}

/**
 * How a row's clips lie over each other, or null when none does. Kept per array, so an array of
 * clips must never have its clips moved in place.
 */
export function getRowStacking(clips: readonly ClipRenderModel[]): RowStacking | null {
    let stacking = stackings.get(clips);
    if (stacking === undefined) {
        stacking = isFlatInOrder(clips) ? null : stackRow(clips);
        stackings.set(clips, stacking);
    }
    return stacking;
}

/** Where beats fall on the screen: the view's start and zoom, and the device px in a CSS px. */
export type DeviceView = Pick<TimelineRenderModel, 'viewportStartBeat' | 'pixelsPerBeat'> & { dpr: number };

/** The whole device pixel a beat falls on. */
function beatPixel(beat: number, { viewportStartBeat, pixelsPerBeat, dpr }: DeviceView): number {
    return Math.round((beat - viewportStartBeat) * pixelsPerBeat * dpr + PIXEL_NOISE);
}

/** The space left at a clip's end, and the width of a cut down a covering clip's side, in device px. */
export function clipGapPixels(dpr: number): number {
    return Math.max(1, Math.round(CLIP_GAP_CSS_PX * dpr));
}

/** Where a clip is drawn from, in device px. */
export function drawnClipLeft(startBeat: number, view: DeviceView): number {
    return beatPixel(startBeat, view);
}

/**
 * Where a clip is drawn to, in device px: the gap short of its end unless another clip covers that
 * end, and never under 1 CSS px or 1 device px from its start.
 */
export function drawnClipRight({ startBeat, endBeat }: BeatSpan, view: DeviceView, endCovered: boolean): number {
    const end = beatPixel(endBeat, view) - (endCovered ? 0 : clipGapPixels(view.dpr));
    return Math.max(beatPixel(startBeat, view) + Math.ceil(view.dpr), end);
}

/**
 * A cut is a line in the row's ground just inside a clip's side, where that side lies on an
 * earlier-drawn clip. Its left side does when the cover starts with the clip. `width` is the
 * clip's drawn width in device px.
 */
export function cutsLeftSide(clip: BeatSpan, stacking: ClipStacking | undefined, width: number, dpr: number): boolean {
    const cover = stacking?.covers[0];
    const startsCovered = cover !== undefined && cover.startBeat <= clip.startBeat + SAME_BEAT;
    return startsCovered && width >= MIN_LEFT_CUT_CLIP_CSS_PX * dpr;
}

/** Whether a clip drawn `width` device px wide takes a cut down its right side. */
export function cutsRightSide(stacking: ClipStacking | undefined, width: number, dpr: number): boolean {
    return (stacking?.endOverEarlier ?? false) && width >= MIN_RIGHT_CUT_CLIP_CSS_PX * dpr;
}

/**
 * The body from `left` to `right`, in device px, split where it starts and stops covering an
 * earlier clip. Each split lies on one whole pixel.
 */
export function forEachBodySegment(
    covers: readonly BeatSpan[],
    view: DeviceView,
    { left, right }: { left: number; right: number },
    visit: (from: number, to: number, covering: boolean) => void
): void {
    let at = left;
    for (const span of covers) {
        const from = Math.min(right, Math.max(at, beatPixel(span.startBeat, view)));
        const to = Math.min(right, Math.max(from, beatPixel(span.endBeat, view)));
        if (from > at) {
            visit(at, from, false);
        }
        if (to > from) {
            visit(from, to, true);
        }
        at = to;
    }
    if (right > at) {
        visit(at, right, false);
    }
}

/**
 * The width a clip's name is fitted into, in CSS px from the clip's start: up to the first later
 * clip over the name line, and none when that clip covers where the name starts. Measured in beats,
 * so scrolling never changes it.
 */
export function clipNameRoom(
    clip: BeatSpan,
    stacking: ClipStacking | undefined,
    view: DeviceView,
    nameInset: number
): number {
    const gap = stacking?.endCovered ? 0 : clipGapPixels(view.dpr) / view.dpr;
    const width = (clip.endBeat - clip.startBeat) * view.pixelsPerBeat - gap;
    const nameStartBeat = clip.startBeat + nameInset / view.pixelsPerBeat;
    const cover = stacking?.coveredBy.find((span) => span.endBeat > nameStartBeat);
    if (!cover) {
        return width;
    }
    if (cover.startBeat <= nameStartBeat) {
        return 0;
    }
    return Math.min(width, (cover.startBeat - clip.startBeat) * view.pixelsPerBeat);
}
