import { interpolateAutomationValue } from '#/modules/Arrangement/useCases';
import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';
import { evaluateAutomationCurve } from '#/utils/automationCurve';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { LANE_HEIGHT, buildCurvePath } from '../../../helpers/automationViewHelpers';

export type LaneGeometry = {
    viewportStartBeat: number;
    viewportEndBeat: number;
    pixelsPerBeat: number;
    vMin: number;
    vMax: number;
    isYZoomed: boolean;
    showZeroLine: boolean;
    beatToX: (beat: number) => number;
    valueToY: (value: number) => number;
    xToBeat: (x: number) => number;
    yToValue: (y: number) => number;
};

export type AutomationCoordFns = {
    getRect: () => DOMRect | undefined;
    xToBeat: (x: number) => number;
    yToValue: (y: number) => number;
};

export type KeyedPoint = { key: string; point: AutomationPoint; index: number };
export type CurvePathSegment = { key: string; pathD: string };
export type RowCurve = { segments: CurvePathSegment[]; outlineD: string; fillD: string };
export type TensionHandle = {
    key: string;
    cx: number;
    cy: number;
    beat: number;
    tension: number;
    point: AutomationPoint;
};
export type RubberBand = { x1: number; y1: number; x2: number; y2: number };
export type RubberBandRect = { x: number; y: number; width: number; height: number };
export type TensionDrag = { beat: number; initialTension: number };

/** Room above the highest value and below the lowest, so a point on either edge stays whole. */
const LANE_PADDING = 9;
/** How far from a point's centre the pointer still reaches it. */
export const POINT_HIT_RADIUS = 12;
/** Beats beyond each edge of the view that still count as in it. */
const VIEW_MARGIN_BEATS = 2;

export type LaneGeometryInput = {
    lane: AutomationLane;
    pixelsPerBeat: number;
    scrollX: number;
    containerWidth: number;
};

export const buildLaneGeometry = ({
    lane,
    pixelsPerBeat,
    scrollX,
    containerWidth,
}: LaneGeometryInput): LaneGeometry => {
    const viewportStartBeat = scrollX / pixelsPerBeat;
    const viewportEndBeat = viewportStartBeat + containerWidth / pixelsPerBeat;

    // Per-lane Y-axis zoom support. The unzoomed ceiling is derived from the
    // fader law rather than read off the stored scalar, so a gain lane saved
    // before the fader widened shares the Y scale of one saved after it.
    const vMin = lane.viewMinValue ?? lane.minValue;
    const vMax = lane.viewMaxValue ?? getAutomationLaneCeiling(lane);
    const vRange = vMax - vMin;
    const isYZoomed = lane.viewMinValue !== undefined || lane.viewMaxValue !== undefined;

    const beatToX = (beat: number): number => (beat - viewportStartBeat) * pixelsPerBeat;
    const valueToY = (value: number): number => {
        const normalized = vRange !== 0 ? (value - vMin) / vRange : 0;
        return LANE_HEIGHT - normalized * (LANE_HEIGHT - 2 * LANE_PADDING) - LANE_PADDING;
    };
    const xToBeat = (x: number): number => x / pixelsPerBeat + viewportStartBeat;
    const yToValue = (y: number): number => {
        const normalized = 1 - (y - LANE_PADDING) / (LANE_HEIGHT - 2 * LANE_PADDING);
        return vMin + Math.max(0, Math.min(1, normalized)) * vRange;
    };

    return {
        viewportStartBeat,
        viewportEndBeat,
        pixelsPerBeat,
        vMin,
        vMax,
        isYZoomed,
        showZeroLine: vMin < 0 && vMax > 0,
        beatToX,
        valueToY,
        xToBeat,
        yToValue,
    };
};

/**
 * Automation value at `beat`, or null when the lane has no points.
 *
 * Single pass, no intermediate arrays: this runs once per lane per animation
 * frame, so the two `filter` calls it replaces were allocating two arrays per
 * lane per frame. Scanning in array order picks the same two points the
 * filters did, for sorted and unsorted point lists alike.
 */
export const valueAtBeat = (points: AutomationLane['points'], beat: number): number | null => {
    if (points.length === 0) {
        return null;
    }

    let lastBefore: AutomationPoint | undefined;
    let firstAfter: AutomationPoint | undefined;
    for (const point of points) {
        if (point.beat <= beat) {
            lastBefore = point;
            continue;
        }
        if (firstAfter === undefined) {
            firstAfter = point;
        }
    }

    if (lastBefore === undefined) {
        return points[0]?.value ?? null;
    }
    if (firstAfter === undefined) {
        return lastBefore.value;
    }
    return interpolateAutomationValue(lastBefore, firstAfter, beat);
};

/**
 * Each point of a run with a key that survives edits elsewhere: its beat and its place among points on that
 * beat. The run has to start on the first point of its beat.
 */
export const keyPoints = (points: readonly AutomationPoint[], first = 0, end = points.length): KeyedPoint[] => {
    const countByBeat = new Map<number, number>();
    return points.slice(first, end).map((point, offset) => {
        const place = countByBeat.get(point.beat) ?? 0;
        countByBeat.set(point.beat, place + 1);
        return { key: `${point.beat}:${place}`, point, index: first + offset };
    });
};

/** The index of the first point whose beat passes `isReached`, by bisection over points in beat order. */
const firstIndexWhere = (points: readonly AutomationPoint[], isReached: (beat: number) => boolean): number => {
    let low = 0;
    let high = points.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const point = points[middle];
        if (point !== undefined && !isReached(point.beat)) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
};

export const keyPointsOnBeat = (points: readonly AutomationPoint[], beat: number): KeyedPoint[] => {
    const first = firstIndexWhere(points, (candidate) => candidate >= beat);
    const end = firstIndexWhere(points, (candidate) => candidate > beat);
    return keyPoints(points, first, end);
};

/**
 * The points in view and one beyond each side of it: the stretches that reach in, and the neighbours that
 * place a label. Nothing else of a long lane is worked through.
 */
export const keyPointsNearView = (points: readonly AutomationPoint[], geometry: LaneGeometry): KeyedPoint[] => {
    const earliest = geometry.viewportStartBeat - VIEW_MARGIN_BEATS;
    const latest = geometry.viewportEndBeat + VIEW_MARGIN_BEATS;
    const firstInView = firstIndexWhere(points, (beat) => beat >= earliest);
    const pastView = firstIndexWhere(points, (beat) => beat > latest);

    const before = points[Math.max(0, firstInView - 1)];
    if (before === undefined) {
        return [];
    }
    const first = firstIndexWhere(points, (beat) => beat >= before.beat);
    return keyPoints(points, first, pastView + 1);
};

const isBeatInView = (beat: number, geometry: LaneGeometry): boolean =>
    beat >= geometry.viewportStartBeat - VIEW_MARGIN_BEATS && beat <= geometry.viewportEndBeat + VIEW_MARGIN_BEATS;

export const visibleLanePoints = (keyedPoints: readonly KeyedPoint[], geometry: LaneGeometry): KeyedPoint[] =>
    keyedPoints.filter(({ point }) => isBeatInView(point.beat, geometry));

export type RowCurveInput = {
    lane: AutomationLane;
    keyedPoints: readonly KeyedPoint[];
    geometry: LaneGeometry;
};

/** One path per segment whose span touches the view, and one fill under the whole run of them. */
export const buildRowCurve = ({ lane, keyedPoints, geometry }: RowCurveInput): RowCurve => {
    const { viewportStartBeat, viewportEndBeat, beatToX, valueToY } = geometry;

    const segments: CurvePathSegment[] = [];
    const curves: string[] = [];
    let start: AutomationPoint | undefined;
    let end: AutomationPoint | undefined;
    for (const { key, point, index } of keyedPoints) {
        const next = lane.points[index + 1];
        if (next === undefined) {
            continue;
        }
        const endsBeforeView = next.beat < viewportStartBeat - VIEW_MARGIN_BEATS;
        const startsAfterView = point.beat > viewportEndBeat + VIEW_MARGIN_BEATS;
        if (endsBeforeView || startsAfterView) {
            continue;
        }
        const curve = buildCurvePath(point, next, beatToX, valueToY, lane.points[index - 1], lane.points[index + 2]);
        segments.push({ key, pathD: `M ${beatToX(point.beat)} ${valueToY(point.value)} ${curve}` });
        curves.push(curve);
        start ??= point;
        end = next;
    }

    if (start === undefined || end === undefined) {
        return { segments, outlineD: '', fillD: '' };
    }
    const baseY = valueToY(geometry.showZeroLine ? 0 : geometry.vMin);
    const startX = beatToX(start.beat);
    const outlineD = `M ${startX} ${valueToY(start.value)} ${curves.join(' ')}`;
    return { segments, outlineD, fillD: `${outlineD} L ${beatToX(end.beat)} ${baseY} L ${startX} ${baseY} Z` };
};

const ringValue = (
    points: readonly AutomationPoint[],
    index: number,
    point: AutomationPoint,
    next: AutomationPoint
): number => {
    // A jump has no curve to sit on, and halfway up it keeps the ring clear of both its points.
    if (next.beat === point.beat) {
        return (point.value + next.value) / 2;
    }
    return evaluateAutomationCurve({
        firstPoint: point,
        secondPoint: next,
        beat: (point.beat + next.beat) / 2,
        previousPoint: points[index - 1],
        nextPoint: points[index + 2],
    });
};

/**
 * A ring on each bendable segment with both ends in view, on the curve at its middle beat, or halfway up
 * a jump. Where a zoomed range puts that outside the lane, the ring stays at the edge, within reach.
 */
export const buildTensionHandles = ({ lane, keyedPoints, geometry }: RowCurveInput): TensionHandle[] => {
    const tensionHandles: TensionHandle[] = [];
    for (const { key, point, index } of keyedPoints) {
        const next = lane.points[index + 1];
        if (next === undefined || point.curve === 'step' || point.curve === 'linear') {
            continue;
        }
        if (!isBeatInView(point.beat, geometry) || !isBeatInView(next.beat, geometry)) {
            continue;
        }
        const middleBeat = (point.beat + next.beat) / 2;
        const value = ringValue(lane.points, index, point, next);
        tensionHandles.push({
            key,
            cx: geometry.beatToX(middleBeat),
            cy: Math.min(LANE_HEIGHT - LANE_PADDING, Math.max(LANE_PADDING, geometry.valueToY(value))),
            beat: point.beat,
            tension: point.tension,
            point,
        });
    }
    return tensionHandles;
};

export const buildRubberBandRect = (rubberBand: RubberBand | null): RubberBandRect | null => {
    if (rubberBand === null || Math.abs(rubberBand.x2 - rubberBand.x1) <= 3) {
        return null;
    }
    return {
        x: Math.min(rubberBand.x1, rubberBand.x2),
        y: Math.min(rubberBand.y1, rubberBand.y2),
        width: Math.abs(rubberBand.x2 - rubberBand.x1),
        height: Math.abs(rubberBand.y2 - rubberBand.y1),
    };
};
