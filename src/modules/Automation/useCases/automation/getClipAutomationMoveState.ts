import { type ClipAutomationLaneActionSnapshot } from '#/modules/Arrangement/events';

import { type AutomationPointSnapshot } from '../../events/automationSnapshots';
import { automationStore } from '../../stores/automationStore';

type GetClipAutomationMoveStateInput = {
    clipId: string;
    /** Absent: every lane stays on the track it is on. */
    targetTrackId?: string;
    beatDelta: number;
    /** Optional projected clip-scoped lanes to shift instead of reading live store state. */
    lanes?: readonly ClipAutomationLaneActionSnapshot[];
};

function clonePoints(points: readonly AutomationPointSnapshot[]): AutomationPointSnapshot[] {
    return points.map((point) => ({
        ...point,
        ...(point.cp1 ? { cp1: { ...point.cp1 } } : {}),
        ...(point.cp2 ? { cp2: { ...point.cp2 } } : {}),
    }));
}

function sortSnapshots(snapshots: ClipAutomationLaneActionSnapshot[]): ClipAutomationLaneActionSnapshot[] {
    return snapshots.sort((left, right) => left.id.localeCompare(right.id));
}

export function getClipAutomationMoveState({
    clipId,
    targetTrackId,
    beatDelta,
    lanes,
}: GetClipAutomationMoveStateInput): {
    previous: ClipAutomationLaneActionSnapshot[];
    next: ClipAutomationLaneActionSnapshot[];
} {
    const clipLanes = lanes ?? (automationStore.value?.lanes ?? []).filter((lane) => lane.clipId === clipId);
    const previous = sortSnapshots(
        clipLanes.map((lane) => ({ id: lane.id, trackId: lane.trackId, points: clonePoints(lane.points) }))
    );
    const next = sortSnapshots(
        clipLanes.map((lane) => ({
            id: lane.id,
            trackId: targetTrackId ?? lane.trackId,
            points: clonePoints(lane.points)
                .map((point) => ({ ...point, beat: Math.max(0, point.beat + beatDelta) }))
                .sort((left, right) => left.beat - right.beat),
        }))
    );
    return { previous, next };
}
