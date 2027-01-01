import { type AutomationPoint } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';

type PointTarget = Pick<AutomationPoint, 'id' | 'beat' | 'value' | 'curve'>;

function findTargetPoint(
    points: readonly AutomationPoint[],
    target: PointTarget,
    expectedTension: number
): AutomationPoint | undefined {
    const candidates = points.filter((point) => {
        if (target.id !== undefined) {
            return point.id === target.id;
        }
        return Math.abs(point.beat - target.beat) < 0.05;
    });
    const point = candidates[0];
    if (
        candidates.length !== 1 ||
        point === undefined ||
        point.id !== target.id ||
        point.beat !== target.beat ||
        point.value !== target.value ||
        point.curve !== target.curve ||
        point.tension !== expectedTension
    ) {
        return undefined;
    }
    return point;
}

export function setAutomationPointTension(
    laneId: string,
    target: PointTarget,
    change: { expectedTension: number; tension: number }
): boolean {
    const { expectedTension, tension } = change;
    const state = automationStore.value;
    const lane = state?.lanes.find((candidate) => candidate.id === laneId);
    if (!state || !lane || lane.linkedLaneId || !Number.isFinite(tension) || tension < -1 || tension > 1) {
        return false;
    }

    const point = findTargetPoint(lane.points, target, expectedTension);
    if (point === undefined) {
        return false;
    }
    if (point.tension === tension) {
        return true;
    }

    automationStore.set({
        lanes: state.lanes.map((candidate) => {
            if (candidate !== lane) {
                return candidate;
            }
            return {
                ...candidate,
                points: candidate.points.map((current) => {
                    if (current === point) {
                        return { ...current, tension };
                    }
                    return current;
                }),
            };
        }),
    });
    return true;
}
