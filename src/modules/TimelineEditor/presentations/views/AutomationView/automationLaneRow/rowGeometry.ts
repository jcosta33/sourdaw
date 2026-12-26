import { interpolateAutomationValue } from '#/modules/Arrangement/useCases';
import { getAutomationLaneCeiling, getSelectionBounds } from '#/modules/Automation/useCases';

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

export type CurvePathSegment = { pathD: string; fillD: string };
export type TensionHandle = { cx: number; cy: number; beat: number; tension: number };
export type SelectionBounds = {
    minBeat: number;
    maxBeat: number;
    minValue: number;
    maxValue: number;
};
export type SelectionOverlay = {
    box: { x: number; y: number; width: number; height: number };
    handles: Array<{ x: number; y: number }>;
};
export type RubberBand = { x1: number; y1: number; x2: number; y2: number };
export type RubberBandRect = { x: number; y: number; width: number; height: number };
export type TensionDrag = { beat: number; initialTension: number };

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
        return LANE_HEIGHT - normalized * (LANE_HEIGHT - 8) - 4;
    };
    const xToBeat = (x: number): number => x / pixelsPerBeat + viewportStartBeat;
    const yToValue = (y: number): number => {
        const normalized = 1 - (y - 4) / (LANE_HEIGHT - 8);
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

export const visibleLanePoints = (lane: AutomationLane, geometry: LaneGeometry): AutomationPoint[] =>
    lane.points.filter(
        (param) => param.beat >= geometry.viewportStartBeat - 2 && param.beat <= geometry.viewportEndBeat + 2
    );

export type CurvePathInput = {
    lane: AutomationLane;
    visiblePoints: readonly AutomationPoint[];
    beatToX: (beat: number) => number;
    valueToY: (value: number) => number;
};

export const buildRowPathSegments = ({
    lane,
    visiblePoints,
    beatToX,
    valueToY,
}: CurvePathInput): CurvePathSegment[] => {
    const firstVisible = visiblePoints[0];
    if (firstVisible === undefined) {
        return [];
    }

    const pointIndexByRef = new Map(lane.points.map((param, idx) => [param, idx]));
    let pathD = `M ${beatToX(firstVisible.beat)} ${valueToY(firstVisible.value)}`;
    for (let index = 0; index < visiblePoints.length - 1; index++) {
        const current = visiblePoints[index];
        const next = visiblePoints[index + 1];
        if (current === undefined || next === undefined) {
            continue;
        }
        const allIdx = pointIndexByRef.get(current) ?? -1;
        const prevPt = allIdx > 0 ? lane.points[allIdx - 1] : undefined;
        const nextPt = allIdx < lane.points.length - 1 ? lane.points[allIdx + 1] : undefined;
        pathD += ` ${buildCurvePath(current, next, beatToX, valueToY, prevPt, nextPt)}`;
    }

    const lastVisible = visiblePoints[visiblePoints.length - 1];
    if (visiblePoints.length > 1 && lastVisible !== undefined) {
        const fillD = `${pathD} L ${beatToX(lastVisible.beat)} ${LANE_HEIGHT} L ${beatToX(firstVisible.beat)} ${LANE_HEIGHT} Z`;
        return [{ pathD, fillD }];
    }
    return [{ pathD, fillD: '' }];
};

export type TensionHandleInput = {
    visiblePoints: readonly AutomationPoint[];
    beatToX: (beat: number) => number;
    valueToY: (value: number) => number;
};

const resolvePointTension = (tension: number | undefined): number => tension ?? 0;

export const buildTensionHandles = ({ visiblePoints, beatToX, valueToY }: TensionHandleInput): TensionHandle[] => {
    const tensionHandles: TensionHandle[] = [];
    for (let index = 0; index < visiblePoints.length - 1; index++) {
        const p1 = visiblePoints[index];
        const p2 = visiblePoints[index + 1];
        if (p1 === undefined || p2 === undefined) {
            continue;
        }
        if (p1.curve === 'step' || p1.curve === 'linear') {
            continue;
        }
        tensionHandles.push({
            cx: beatToX((p1.beat + p2.beat) / 2),
            cy: valueToY((p1.value + p2.value) / 2),
            beat: p1.beat,
            tension: resolvePointTension(p1.tension),
        });
    }
    return tensionHandles;
};

export const getRowSelectionBounds = (laneId: string, selectedPoints: number[]): SelectionBounds | null => {
    if (selectedPoints.length <= 1) {
        return null;
    }
    return getSelectionBounds(laneId, selectedPoints);
};

export const buildSelectionOverlay = (
    bounds: SelectionBounds | null,
    beatToX: (beat: number) => number,
    valueToY: (value: number) => number
): SelectionOverlay | null => {
    if (bounds === null) {
        return null;
    }
    const minX = beatToX(bounds.minBeat);
    const maxX = beatToX(bounds.maxBeat);
    const maxY = valueToY(bounds.maxValue);
    const minY = valueToY(bounds.minValue);
    return {
        box: { x: minX - 2, y: maxY - 2, width: maxX - minX + 4, height: minY - maxY + 4 },
        handles: [
            { x: minX, y: maxY },
            { x: maxX, y: maxY },
            { x: minX, y: minY },
            { x: maxX, y: minY },
        ],
    };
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
