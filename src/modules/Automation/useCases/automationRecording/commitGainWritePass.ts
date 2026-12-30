import { trackStore } from '#/modules/Arrangement/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';
import { selectAutomationWritePassRegion } from '../../services/selectAutomationWritePassRegion';
import { automationStore } from '../../stores/automationStore';
import { DEFAULT_BEAT_MERGE_EPSILON } from '../automation/batchAddAutomationPoints';
import { mergeAutomationPointBatch } from '../automation/mergeAutomationPointBatch';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';
import { writePassCompBaselines } from './writePassCompBaselines';

type Input = { laneId: string; points: AutomationPoint[]; startBeat: number; endBeat: number };

export function commitGainWritePass({ laneId, points, startBeat, endBeat }: Input): boolean {
    const state = automationStore.value;
    const lane = state?.lanes.find((candidate) => candidate.id === laneId);
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === lane?.trackId);
    if (
        !state || !lane || lane.parameterId !== 'gain' || lane.clipId !== undefined ||
        lane.linkedLaneId !== undefined || !lane.enabled || !track || track.frozen || track.automationMode !== 'write'
    ) {
        return false;
    }
    if (points.length === 0 || !Number.isFinite(startBeat) || !Number.isFinite(endBeat) || endBeat <= startBeat) {
        return false;
    }
    const passId = crypto.randomUUID();
    const thinned = simplifyGesturePoints(points).map((point, index) => ({ ...point, id: `auto-point-${passId}-${index}` }));
    const merged = mergeAutomationPointBatch(
        lane.points.filter((point) => point.beat < startBeat || point.beat > endBeat),
        thinned,
        DEFAULT_BEAT_MERGE_EPSILON
    );
    if (merged === null) {
        return true;
    }
    const passes: AutomationWritePassComp['passes'] = [...(lane.writePassComp?.passes ?? [])];
    if (lane.writePassComp === undefined && lane.points.length > 0) {
        passes.push({
            id: crypto.randomUUID(), kind: 'original',
            startBeat,
            endBeat,
            points: structuredClone(lane.points),
        });
    }
    const precedingIndex = merged.findLastIndex((point) => point.beat < startBeat);
    const followingIndex = merged.findIndex((point) => point.beat > endBeat);
    const sourcePoints = merged.slice(Math.max(0, precedingIndex), followingIndex < 0 ? merged.length : followingIndex + 1);
    const pass = { id: passId, kind: 'recorded' as const, startBeat, endBeat, points: structuredClone(sourcePoints) };
    passes.push(pass);
    const writePassComp = selectAutomationWritePassRegion(
        {
            editId: passId,
            editPoints: merged.filter((point) => point.id?.startsWith(`auto-point-${passId}-`)),
            passes,
            selection: lane.writePassComp?.selection ?? [],
        },
        { passId: pass.id, startBeat, endBeat }
    );
    const previous = writePassCompBaselines.get(laneId);
    const followsPrevious = previous !== undefined && valuesEqual(previous.afterPoints, lane.points) &&
        valuesEqual(previous.afterComp, lane.writePassComp ?? null);
    const beforePoints = followsPrevious ? previous.beforePoints : structuredClone(lane.points);
    const beforeComp = followsPrevious ? previous.beforeComp : structuredClone(lane.writePassComp ?? null);
    automationStore.set({ lanes: state.lanes.map((candidate) => candidate.id === laneId ? { ...candidate, points: merged, writePassComp } : candidate) });
    writePassCompBaselines.set(laneId, { beforePoints, afterPoints: structuredClone(merged), beforeComp, afterComp: structuredClone(writePassComp) });
    return true;
}
