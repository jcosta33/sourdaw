import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane, type AutomationPoint, type AutomationWritePassComp } from '../../models/Automation';
import { selectAutomationWritePassRegion } from '../../services/selectAutomationWritePassRegion';
import { automationStore } from '../../stores/automationStore';
import { activePointDrags } from '../automation/activePointDragState';
import { DEFAULT_BEAT_MERGE_EPSILON } from '../automation/batchAddAutomationPoints';
import { mergeAutomationPointBatch } from '../automation/mergeAutomationPointBatch';
import { simplifyGesturePoints } from '../automation/simplifyGesturePoints';

import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { captureLaneBaseline } from './captureLaneBaseline';
import { gainWriteIdentityKey } from './gainWriteIdentityKey';
import { publishGainWritePass } from './publishGainWritePass';
import { type RecordingSession } from './recordingSessionState';
import { retainedGainWritePasses } from './retainedGainWritePasses';
import { writePassCompBaselines } from './writePassCompBaselines';

type Input = {
    laneId: string;
    trackId: string;
    points: AutomationPoint[];
    startBeat: number;
    endBeat: number;
    identity?: RecordingSession['gainWriteIdentity'];
    retained?: ReturnType<typeof retainedGainWritePasses.get>;
};
type Pin = NonNullable<RecordingSession['gainWriteIdentity']>;
type Result = 'unhandled' | 'handled' | 'retained';
type PreparedPass = { merged: AutomationPoint[]; writePassComp: AutomationWritePassComp | undefined };

function classifyCapturedSpan({ points, startBeat, endBeat }: Input): 'unusable' | 'point' | 'range' {
    if (points.length === 0 || !Number.isFinite(startBeat) || !Number.isFinite(endBeat) || endBeat < startBeat) {
        return 'unusable';
    }
    if (endBeat === startBeat) {
        return 'point';
    }
    return 'range';
}

function eligibleLane(lane: AutomationLane | undefined): lane is AutomationLane {
    return (
        lane !== undefined &&
        lane.parameterId === 'gain' &&
        lane.clipId === undefined &&
        lane.linkedLaneId === undefined &&
        lane.enabled
    );
}

function writableGainLane({ laneId, trackId, retained, identity }: Input): AutomationLane | undefined {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!eligibleLane(lane) || !track || track.frozen) {
        return undefined;
    }
    if (retained === undefined && identity === undefined && track.automationMode !== 'write') {
        return undefined;
    }
    return lane;
}

function retainUnavailablePass(input: Input, pin: Pin | undefined, passId: string): Result {
    const { laneId, trackId, points, startBeat, endBeat, retained } = input;
    if (pin === undefined || classifyCapturedSpan(input) === 'unusable') {
        return 'unhandled';
    }
    retainedGainWritePasses.set(gainWriteIdentityKey(pin), {
        laneId,
        trackId,
        points: structuredClone(points),
        startBeat,
        endBeat,
        passId,
        pin,
        segment: retained?.segment ?? writePassCompBaselines.get(laneId),
    });
    notifyUser(
        'The Gain automation pass is held only in this session because its original Gain lane is unavailable. It cannot be written to a different or recreated lane. Retry before closing or switching projects if the original lane becomes writable.',
        'error'
    );
    return 'retained';
}

function uncoveredPassRanges(
    passes: AutomationWritePassComp['passes'],
    startBeat: number,
    endBeat: number
): Array<Pick<Input, 'startBeat' | 'endBeat'>> {
    const ranges: Array<Pick<Input, 'startBeat' | 'endBeat'>> = [];
    const ordered = [...passes].sort((left, right) => left.startBeat - right.startBeat);
    let cursor = startBeat;
    for (const pass of ordered) {
        if (pass.endBeat <= cursor) {
            continue;
        }
        if (pass.startBeat >= endBeat) {
            break;
        }
        if (pass.startBeat > cursor) {
            ranges.push({ startBeat: cursor, endBeat: pass.startBeat });
        }
        cursor = Math.max(cursor, pass.endBeat);
        if (cursor >= endBeat) {
            break;
        }
    }
    if (cursor < endBeat) {
        ranges.push({ startBeat: cursor, endBeat });
    }
    return ranges;
}

function prepareGainPass(lane: AutomationLane, input: Input, passId: string) {
    const { points, startBeat, endBeat } = input;
    const thinned = simplifyGesturePoints(points).map((point, index) => ({
        ...point,
        id: `auto-point-${passId}-${index}`,
    }));
    const merged = mergeAutomationPointBatch(
        lane.points.filter((point) => point.beat < startBeat || point.beat > endBeat),
        thinned,
        DEFAULT_BEAT_MERGE_EPSILON
    );
    if (merged === null) {
        return null;
    }
    const existingPasses = lane.writePassComp?.passes ?? [];
    const passes: AutomationWritePassComp['passes'] = [...existingPasses];
    if (lane.points.length > 0) {
        for (const range of uncoveredPassRanges(existingPasses, startBeat, endBeat)) {
            passes.push({
                id: crypto.randomUUID(),
                kind: 'original',
                ...range,
                points: structuredClone(lane.points),
            });
        }
    }
    const precedingIndex = merged.findLastIndex((point) => point.beat < startBeat);
    const followingIndex = merged.findIndex((point) => point.beat > endBeat);
    const sourceStart = Math.max(0, precedingIndex);
    const sourceEnd = followingIndex < 0 ? merged.length : followingIndex + 1;
    const sourcePoints = merged.slice(sourceStart, sourceEnd);
    const pass = {
        id: passId,
        kind: 'recorded' as const,
        startBeat,
        endBeat,
        points: structuredClone(sourcePoints),
    };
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
    return { merged, writePassComp };
}

function pointsWithoutActiveDrag(points: AutomationPoint[], laneId: string): AutomationPoint[] {
    const active = activePointDrags.get(laneId);
    if (!active) {
        return points;
    }
    const candidates = points.filter((point) => {
        if (active.pointId !== undefined) {
            return point.id === active.pointId;
        }
        return Math.abs(point.beat - active.currentBeat) < 0.05 && point.value === active.currentValue;
    });
    if (candidates.length !== 1) {
        return points;
    }
    const target = candidates[0];
    return points
        .map((point) => (point === target ? { ...point, beat: active.origBeat, value: active.origValue } : point))
        .sort((left, right) => left.beat - right.beat);
}

function recordingBaseline(lane: AutomationLane, previous: ReturnType<typeof writePassCompBaselines.get>) {
    const reverted = pointsWithoutActiveDrag(lane.points, lane.id);
    const followsPoints =
        previous !== undefined &&
        (valuesEqual(previous.afterPoints, lane.points) || valuesEqual(previous.afterPoints, reverted));
    const followsPrevious =
        previous !== undefined && followsPoints && valuesEqual(previous.afterComp, lane.writePassComp ?? null);
    return {
        beforePoints: followsPrevious ? previous.beforePoints : structuredClone(reverted),
        beforeComp: followsPrevious ? previous.beforeComp : structuredClone(lane.writePassComp ?? null),
    };
}

function publishPreparedPass(input: Input, lane: AutomationLane, passId: string, prepared: PreparedPass): Result {
    const { laneId, points, startBeat, endBeat, identity, retained } = input;
    const { merged, writePassComp } = prepared;
    const previous = retained?.segment ?? writePassCompBaselines.get(laneId);
    const { beforePoints, beforeComp } = recordingBaseline(lane, previous);
    const after = { ...lane, points: merged };
    if (writePassComp !== undefined) {
        after.writePassComp = writePassComp;
    }
    const published = publishGainWritePass(lane, after, retained?.pin ?? identity);
    if (published.status === 'retained') {
        retainedGainWritePasses.set(gainWriteIdentityKey(published.pin), {
            laneId,
            trackId: retained?.trackId ?? lane.trackId,
            points: structuredClone(points),
            startBeat,
            endBeat,
            passId,
            pin: published.pin,
            segment: previous,
        });
        logger.error(new Error('Gain automation recording publication failed', { cause: published.error }));
        notifyUser(
            'The Gain automation pass is held in this session. Press Stop again to write it to the open project before closing or switching projects.',
            'error'
        );
        return 'retained';
    }
    retainedGainWritePasses.delete(gainWriteIdentityKey(published.pin));
    if (published.warning !== undefined) {
        logger.warn(
            new Error('Gain automation was published before a later project update failed', {
                cause: published.warning,
            })
        );
        notifyUser('Gain automation was recorded, but updating the project reported an error.', 'warning');
    }
    captureLaneBaseline(laneId);
    writePassCompBaselines.set(laneId, {
        beforePoints,
        afterPoints: structuredClone(pointsWithoutActiveDrag(merged, laneId)),
        beforeComp,
        afterComp: structuredClone(writePassComp ?? null),
    });
    return 'handled';
}

function publishRetainedPoint(input: Input, lane: AutomationLane, passId: string): Result {
    const merged = mergeAutomationPointBatch(
        lane.points,
        simplifyGesturePoints(input.points),
        DEFAULT_BEAT_MERGE_EPSILON
    );
    if (merged === null) {
        return 'retained';
    }
    captureLaneBaseline(lane.id);
    return publishPreparedPass(input, lane, passId, { merged, writePassComp: lane.writePassComp });
}

export function commitGainWritePass(input: Input): Result {
    const { laneId, identity, retained } = input;
    const lane = writableGainLane(input);
    const passId = retained?.passId ?? crypto.randomUUID();
    const pin = retained?.pin ?? identity;
    if (!lane || (pin !== undefined && !valuesEqual(pin, captureGainWriteIdentity(input.trackId)))) {
        return retainUnavailablePass(input, pin, passId);
    }
    const span = classifyCapturedSpan(input);
    if (span === 'unusable') {
        return 'unhandled';
    }
    if (span === 'point') {
        if (retained === undefined) {
            return 'unhandled';
        }
        return publishRetainedPoint(input, lane, passId);
    }
    captureLaneBaseline(laneId);
    const prepared = prepareGainPass(lane, input, passId);
    if (prepared === null) {
        return 'handled';
    }
    return publishPreparedPass(input, lane, passId, prepared);
}
