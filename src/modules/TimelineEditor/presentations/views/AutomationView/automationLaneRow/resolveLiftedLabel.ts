import { type AutomationPoint } from '../../../../models/AutomationViewTypes';

import { type LiftedLabel } from './LaneLiftedLabel';
import { type KeyedPoint, type LaneGeometry, type TensionHandle } from './rowGeometry';

export type LiftedLabelInput = {
    keyedPoints: readonly KeyedPoint[];
    geometry: LaneGeometry;
    tensionHandles: readonly TensionHandle[];
    tensionBeat: number | null;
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

const resolveTensionLabel = (tensionHandles: readonly TensionHandle[], tensionBeat: number): LiftedLabel | null => {
    // The last ring on a beat is drawn on top, so it is the one the pointer can drag.
    const handle = tensionHandles.findLast((candidate) => candidate.beat === tensionBeat);
    if (handle === undefined) {
        return null;
    }
    const sign = handle.tension >= 0 ? '+' : '';
    return { x: handle.cx, y: handle.cy, text: `${sign}${handle.tension.toFixed(2)}` };
};

export const resolveLiftedLabel = (input: LiftedLabelInput): ResolvedLiftedLabel => {
    const { keyedPoints, geometry, tensionHandles, tensionBeat, dragPointBeat, formatValue } = input;
    if (tensionBeat !== null) {
        return { label: resolveTensionLabel(tensionHandles, tensionBeat), pointKey: null };
    }

    let beat = input.hoveredBeat;
    let held = input.enteredPoint;
    if (dragPointBeat !== null) {
        beat = dragPointBeat;
        held = input.pressedPoint;
    }
    const onBeat = keyedPoints.filter(({ point }) => point.beat === beat);
    // Where the held point is not among them, the last stands in: it is drawn on top.
    const lifted = onBeat.find(({ point }) => isHeldPoint(point, held)) ?? onBeat.at(-1);
    if (lifted === undefined) {
        return { label: null, pointKey: null };
    }

    const { point, key } = lifted;
    const label = { x: geometry.beatToX(point.beat), y: geometry.valueToY(point.value), text: formatValue(point.value) };
    return { label, pointKey: key };
};
