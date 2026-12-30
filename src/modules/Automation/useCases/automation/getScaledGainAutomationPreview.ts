import { evaluateAutomationLaneAtBeat } from '#/utils/evaluateAutomationLaneAtBeat';

import { automationStore } from '../../stores/automationStore';

import { getAutomationLaneCeiling } from './getAutomationLaneCeiling';
import { transformAutomationPoints } from './transformAutomationPoints';

export function getScaledGainAutomationPreview(laneId: string, factor: number) {
    const lanes = automationStore.value?.lanes ?? [];
    const lane = lanes.find((candidate) => candidate.id === laneId);
    if (
        lane === undefined ||
        lane.parameterId !== 'gain' ||
        lane.clipId !== undefined ||
        lane.linkedLaneId !== undefined ||
        lane.points.length === 0 ||
        lanes.some((candidate) => candidate.linkedLaneId === laneId) ||
        !Number.isFinite(factor) ||
        factor <= 0 ||
        factor > 16
    ) {
        return null;
    }

    const proposedLane = { ...lane, points: transformAutomationPoints(lane, { type: 'scale', factor }) };
    return {
        laneId: lane.id,
        trackId: lane.trackId,
        points: proposedLane.points,
        valueAtBeat: (beat: number) =>
            evaluateAutomationLaneAtBeat<typeof proposedLane>({
                laneId,
                beat,
                getLane: (id) => (id === laneId ? proposedLane : undefined),
                resolveLaneCeiling: getAutomationLaneCeiling,
                resolveLaneDeclaredMax: (candidate) => candidate.maxValue,
            }),
    };
}
