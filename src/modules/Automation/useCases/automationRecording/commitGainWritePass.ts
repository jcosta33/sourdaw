import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { valuesEqual } from '#/utils/structuralEquality';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';
import { selectAutomationWritePassRegion } from '../../services/selectAutomationWritePassRegion';
import { automationStore } from '../../stores/automationStore';
import { DEFAULT_BEAT_MERGE_EPSILON } from '../automation/batchAddAutomationPoints';
import { mergeAutomationPointBatch } from '../automation/mergeAutomationPointBatch';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';
import { writePassCompBaselines } from './writePassCompBaselines';
import { captureLaneBaseline } from './captureLaneBaseline';
import { publishGainWritePass } from './publishGainWritePass';
import { retainedGainWritePasses } from './retainedGainWritePasses';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { type RecordingSession } from './recordingSessionState';

type Input = { laneId: string; trackId: string; points: AutomationPoint[]; startBeat: number; endBeat: number; identity?: RecordingSession['gainWriteIdentity']; retained?: ReturnType<typeof retainedGainWritePasses.get> };

export function commitGainWritePass({ laneId, trackId, points, startBeat, endBeat, identity, retained }: Input): boolean {
    const state = automationStore.value;
    const lane = state?.lanes.find((candidate) => candidate.id === laneId);
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    const passId = retained?.passId ?? crypto.randomUUID();
    const pin = retained?.pin ?? identity;
    if (
        !state || !lane || lane.parameterId !== 'gain' || lane.clipId !== undefined ||
        lane.linkedLaneId !== undefined || !lane.enabled || !track || track.frozen ||
        (retained === undefined && track.automationMode !== 'write')
    ) {
        if (pin !== undefined && points.length > 0 && endBeat > startBeat) {
            retainedGainWritePasses.set(gainWriteIdentityKey(pin), {
                laneId, trackId, points: structuredClone(points), startBeat, endBeat, passId, pin,
                segment: retained?.segment ?? writePassCompBaselines.get(laneId),
            });
            notifyUser('The Gain automation pass is retained in this session because its original lane is unavailable.', 'error');
            return true;
        }
        return false;
    }
    if (points.length === 0 || !Number.isFinite(startBeat) || !Number.isFinite(endBeat) || endBeat <= startBeat) {
        return false;
    }
    captureLaneBaseline(laneId);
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
    const previous = retained?.segment ?? writePassCompBaselines.get(laneId);
    const followsPrevious = previous !== undefined && valuesEqual(previous.afterPoints, lane.points) &&
        valuesEqual(previous.afterComp, lane.writePassComp ?? null);
    const beforePoints = followsPrevious ? previous.beforePoints : structuredClone(lane.points);
    const beforeComp = followsPrevious ? previous.beforeComp : structuredClone(lane.writePassComp ?? null);
    const published = publishGainWritePass(lane, { ...lane, points: merged, writePassComp }, retained?.pin ?? identity);
    if (published.status === 'retained') {
        retainedGainWritePasses.set(gainWriteIdentityKey(published.pin), {
            laneId, trackId: retained?.trackId ?? lane.trackId, points: structuredClone(points), startBeat, endBeat, passId,
            pin: published.pin, segment: previous,
        });
        logger.error(new Error('Gain automation recording publication failed', { cause: published.error }));
        notifyUser('The Gain automation pass is retained in this session. Press Stop again to save it.', 'error');
        return true;
    }
    retainedGainWritePasses.delete(gainWriteIdentityKey(published.pin));
    if (published.warning !== undefined) {
        logger.warn(new Error('Gain automation was published before a later project update failed', { cause: published.warning }));
        notifyUser('Gain automation was recorded, but updating the project reported an error.', 'warning');
    }
    writePassCompBaselines.set(laneId, { beforePoints, afterPoints: structuredClone(merged), beforeComp, afterComp: structuredClone(writePassComp) });
    return true;
}
