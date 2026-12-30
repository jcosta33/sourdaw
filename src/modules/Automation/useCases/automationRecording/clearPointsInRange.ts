import { automationStore } from '../../stores/automationStore';

import { recordOrdinaryAutomationWrite } from './writePassCompBaselines';

export function clearPointsInRange(laneId: string, fromBeat: number, toBeat: number): void {
    const state = automationStore.value;
    const before = state?.lanes.find((lane) => lane.id === laneId);
    if (!state || !before) {
        return;
    }
    const points = before.points.filter((point) => point.beat < fromBeat || point.beat > toBeat);
    automationStore.set({
        lanes: state.lanes.map((lane) => (lane.id === laneId ? { ...lane, points } : lane)),
    });
    recordOrdinaryAutomationWrite(before, points);
}
