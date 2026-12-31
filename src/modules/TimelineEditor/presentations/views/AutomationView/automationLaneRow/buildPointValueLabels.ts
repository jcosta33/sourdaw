import { type CurveSpan, type VerticalSpan } from './buildCurveSpan';
import { type LaneOverlayArea } from './buildLaneOverlayAreas';

export type LabelPoint = { key: string; beat: number; value: number; cx: number; cy: number };

export type PointValueLabel = {
    key: string;
    beat: number;
    text: string;
    x: number;
    y: number;
    anchor: 'start' | 'middle' | 'end';
};

export type PointValueLabelsInput = {
    /** Left to right, including points outside the lane, which shape their neighbours' placement. */
    points: readonly LabelPoint[];
    width: number;
    height: number;
    formatValue: (value: number) => string;
    /** A point labelled elsewhere: it takes no room here, and still shapes its neighbours' placement. */
    omittedKey: string | null;
    /** Areas covered by something else, where no label goes. */
    keepClear: readonly LaneOverlayArea[];
    curveSpan: CurveSpan;
};

type Place = Pick<PointValueLabel, 'x' | 'y' | 'anchor'>;
type LabelBox = { left: number; right: number; top: number; bottom: number };
type Room = Pick<PointValueLabelsInput, 'width' | 'height' | 'keepClear' | 'curveSpan'> & {
    placed: readonly LabelBox[];
};

const CHARACTER_WIDTH = 6.2;
/** Clear room kept between two labels. */
const LABEL_ROOM = 6;
const MIN_LABEL_SPACING = 12;
/** Points tried within one such span before the rest of it is passed over. */
const MAX_TRIES_PER_SPAN = 3;
const TEXT_ASCENT = 9;
const TEXT_DESCENT = 3;
const ABOVE_OFFSET = 8;
const BELOW_OFFSET = 17;
/** The nearest a baseline below can come to its point before the text runs into it. */
const MIN_BELOW_OFFSET = 13;
const SIDE_OFFSET = 9;
const SIDE_DROP = 4;
/** The highest a baseline can sit without the top of the text being cut. */
const MIN_BASELINE = 12;
/** Room kept between the text and the curve. Values have no descenders, so their foot is the baseline. */
const CURVE_CLEARANCE = 1;

const isHigher = (point: LabelPoint, neighbour: LabelPoint | undefined): boolean =>
    neighbour !== undefined && point.cy < neighbour.cy;

const placeAbove = ({ cx, cy }: LabelPoint): Place | null => {
    if (cy - ABOVE_OFFSET < MIN_BASELINE) {
        return null;
    }
    return { x: cx, y: cy - ABOVE_OFFSET, anchor: 'middle' };
};

const placeBelow = ({ cx, cy }: LabelPoint, height: number): Place | null => {
    const baseline = Math.min(cy + BELOW_OFFSET, height - TEXT_DESCENT);
    if (baseline - cy < MIN_BELOW_OFFSET) {
        return null;
    }
    return { x: cx, y: baseline, anchor: 'middle' };
};

/** The places to try for a point's label, the preferred one first. */
const orderPlaces = (point: LabelPoint, { isPeak, height }: { isPeak: boolean; height: number }): Place[] => {
    const above = placeAbove(point);
    const below = placeBelow(point, height);
    const left: Place = { x: point.cx - SIDE_OFFSET, y: point.cy + SIDE_DROP, anchor: 'end' };
    const right: Place = { x: point.cx + SIDE_OFFSET, y: point.cy + SIDE_DROP, anchor: 'start' };
    let preferred = below ?? above;
    if (isPeak) {
        preferred = above ?? left;
    }
    return [preferred, above, below, left, right].filter((place) => place !== null);
};

const labelBox = (text: string, { x, y, anchor }: Place): LabelBox => {
    const textWidth = text.length * CHARACTER_WIDTH;
    let left = x - textWidth / 2;
    if (anchor === 'start') {
        left = x;
    }
    if (anchor === 'end') {
        left = x - textWidth;
    }
    return { left, right: left + textWidth, top: y - TEXT_ASCENT, bottom: y + TEXT_DESCENT };
};

const boxesOverlap = (first: LabelBox, second: LabelBox): boolean =>
    first.left < second.right + LABEL_ROOM &&
    second.left < first.right + LABEL_ROOM &&
    first.top < second.bottom &&
    second.top < first.bottom;

const touchesArea = (box: LabelBox, areas: readonly LaneOverlayArea[]): boolean =>
    areas.some(
        (area) => box.left <= area.right && area.left <= box.right && box.top <= area.bottom && area.top <= box.bottom
    );

const isCrossedByCurve = (box: LabelBox, baseline: number, curveSpan: CurveSpan): boolean => {
    const crosses = ({ top, bottom }: VerticalSpan): boolean => top <= baseline + CURVE_CLEARANCE && bottom >= box.top;
    const span = curveSpan(box.left - CURVE_CLEARANCE, box.right + CURVE_CLEARANCE, crosses);
    return span !== null && crosses(span);
};

/** The curve is asked last: it is the only test that costs more than a comparison. */
const isFree = (box: LabelBox, baseline: number, { width, height, keepClear, placed, curveSpan }: Room): boolean => {
    const isInside = box.left >= 0 && box.right <= width && box.top >= 0 && box.bottom <= height;
    if (!isInside || touchesArea(box, keepClear) || placed.some((other) => boxesOverlap(box, other))) {
        return false;
    }
    return !isCrossedByCurve(box, baseline, curveSpan);
};

type Spacing = { placedX: number; spanStartX: number; tries: number };

/** Whether the point at `x` is to be tried, counting it. This bounds the work by the width, not the point count. */
const takeTry = (spacing: Spacing, x: number): boolean => {
    if (x - spacing.placedX < MIN_LABEL_SPACING) {
        return false;
    }
    if (x - spacing.spanStartX >= MIN_LABEL_SPACING) {
        spacing.spanStartX = x;
        spacing.tries = 0;
    }
    spacing.tries += 1;
    return spacing.tries <= MAX_TRIES_PER_SPAN;
};

export const buildPointValueLabels = ({
    points,
    width,
    height,
    formatValue,
    omittedKey,
    keepClear,
    curveSpan,
}: PointValueLabelsInput): PointValueLabel[] => {
    const labels: PointValueLabel[] = [];
    const placed: LabelBox[] = [];
    const room: Room = { width, height, keepClear, curveSpan, placed };
    const spacing: Spacing = { placedX: Number.NEGATIVE_INFINITY, spanStartX: Number.NEGATIVE_INFINITY, tries: 0 };
    for (const [index, point] of points.entries()) {
        const isOutsideLane = point.cx < 0 || point.cx > width || point.cy < 0 || point.cy > height;
        if (isOutsideLane || point.key === omittedKey || !takeTry(spacing, point.cx)) {
            continue;
        }
        const isPeak = isHigher(point, points[index - 1]) && isHigher(point, points[index + 1]);
        const text = formatValue(point.value);
        const place = orderPlaces(point, { isPeak, height }).find((candidate) =>
            isFree(labelBox(text, candidate), candidate.y, room)
        );
        if (place === undefined) {
            continue;
        }
        labels.push({ key: point.key, beat: point.beat, text, ...place });
        placed.push(labelBox(text, place));
        spacing.placedX = point.cx;
    }
    return labels;
};
