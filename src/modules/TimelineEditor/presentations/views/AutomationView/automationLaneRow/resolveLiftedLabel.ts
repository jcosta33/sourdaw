import { type AutomationPoint } from '../../../../models/AutomationViewTypes';

import { type LiftedLabel } from './LaneLiftedLabel';
import { type LaneGeometry, type TensionHandle, keyPointsOnBeat, POINT_HIT_RADIUS } from './rowGeometry';

export type LiftedLabelInput = {
    /** The whole lane: a dragged point can leave the view and keeps its label. */
    points: readonly AutomationPoint[];
    geometry: LaneGeometry;
    tensionHandles: readonly TensionHandle[];
    tensionBeat: number | null;
    /** The bend ring last pressed: both rings of a jump share a beat and can lie apart. */
    pressedRingKey: string | null;
    dragPointBeat: number | null;
    hoveredBeat: number | null;
    /** The points last pressed and last entered, which tell apart those sharing a beat. */
    pressedPoint: AutomationPoint | null;
    enteredPoint: AutomationPoint | null;
    formatValue: (value: number) => string;
};

export type ResolvedLiftedLabel = { label: LiftedLabel | null; pointKey: string | null };

/** A drag or an undo moves a point but keeps its id; a point without one is told apart by its value. */
const isHeldPoint = (point: AutomationPoint, held: AutomationPoint | null): boolean => {
    if (held === null) {
        return false;
    }
    if (held.id !== undefined) {
        return point.id === held.id;
    }
    return point.id === undefined && point.value === held.value;
};

const resolveTensionLabel = (tensionHandles: readonly TensionHandle[], ringKey: string | null): LiftedLabel | null => {
    const handle = tensionHandles.find((candidate) => candidate.key === ringKey);
    if (handle === undefined) {
        return null;
    }
    const sign = handle.tension >= 0 ? '+' : '';
    return { x: handle.cx, y: handle.cy, text: `${sign}${handle.tension.toFixed(2)}` };
};

export const resolveLiftedLabel = (input: LiftedLabelInput): ResolvedLiftedLabel => {
    const { points, geometry, tensionHandles, tensionBeat, dragPointBeat, formatValue } = input;
    if (tensionBeat !== null) {
        return { label: resolveTensionLabel(tensionHandles, input.pressedRingKey), pointKey: null };
    }

    let beat = input.hoveredBeat;
    let held = input.enteredPoint;
    if (dragPointBeat !== null) {
        beat = dragPointBeat;
        held = input.pressedPoint;
    }
    if (beat === null) {
        return { label: null, pointKey: null };
    }
    const onBeat = keyPointsOnBeat(points, beat);
    // Where the held point is not among them, the last stands in: it is drawn on top.
    const lifted = onBeat.find(({ point }) => isHeldPoint(point, held)) ?? onBeat.at(-1);
    if (lifted === undefined) {
        return { label: null, pointKey: null };
    }

    const { point, key } = lifted;
    const x = geometry.beatToX(point.beat);
    // A scroll can take a hovered point away with no mouseleave to end the hover.
    const laneWidth = geometry.beatToX(geometry.viewportEndBeat);
    const isOutOfView = x < -POINT_HIT_RADIUS || x > laneWidth + POINT_HIT_RADIUS;
    if (dragPointBeat === null && isOutOfView) {
        return { label: null, pointKey: null };
    }
    const label = {
        x,
        y: geometry.valueToY(point.value),
        text: formatValue(point.value),
    };
    return { label, pointKey: key };
};
