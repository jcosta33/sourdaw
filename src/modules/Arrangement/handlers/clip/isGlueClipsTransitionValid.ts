import { isValidMidiClipGlueTransition } from '#/modules/MIDI/useCases';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type ClipGlueActionSnapshot } from '../../events/arrangementClipAppActions';
import { type Clip } from '../../models/Track';
import { isExactClipSnapshot } from '../../stores/isExactClipSnapshot';
import { getMidiClipGlueSources } from '../../useCases/clipEditing/getMidiClipGlueSources';

type GlueAutomationLane = ClipGlueActionSnapshot['clipAutomationLanes'][number];
type GlueSatelliteEntry = ClipGlueActionSnapshot['clipSatellites'][number];
type BeatPoint = { beat: number };

function migratedEnvelopeMatches(before: GlueSatelliteEntry, after: GlueSatelliteEntry, gluedId: string): boolean {
    if (before.gainEnvelope === null) {
        return after.gainEnvelope === null;
    }
    if (after.gainEnvelope === null || after.gainEnvelope.clipId !== gluedId) {
        return false;
    }
    return valuesEqual({ ...after.gainEnvelope, clipId: before.clipId }, before.gainEnvelope);
}

type SatelliteTransitionInput = {
    before: ClipGlueActionSnapshot;
    after: ClipGlueActionSnapshot;
    firstSourceId: string;
    sourceIdSet: ReadonlySet<string>;
    gluedId: string;
};

export function glueSatellitesTransitionMatches({
    before,
    after,
    firstSourceId,
    sourceIdSet,
    gluedId,
}: SatelliteTransitionInput): boolean {
    const gluedBefore = before.clipSatellites.find((entry) => entry.clipId === gluedId);
    const firstBefore = before.clipSatellites.find((entry) => entry.clipId === firstSourceId);
    const gluedAfter = after.clipSatellites.find((entry) => entry.clipId === gluedId);
    if (!gluedBefore || !firstBefore || !gluedAfter) {
        return false;
    }
    if (gluedBefore.gainEnvelope !== null || gluedBefore.warpState !== null) {
        return false;
    }
    const sourcesCleared = after.clipSatellites
        .filter((entry) => sourceIdSet.has(entry.clipId))
        .every((entry) => entry.gainEnvelope === null && entry.warpState === null);
    return (
        sourcesCleared &&
        valuesEqual(gluedAfter.warpState, firstBefore.warpState) &&
        migratedEnvelopeMatches(firstBefore, gluedAfter, gluedId)
    );
}

type MergedLaneGroup = {
    metadata: Record<string, unknown>;
    points: BeatPoint[];
    objects: Record<string, unknown>[];
    trimPoints: BeatPoint[] | undefined;
    ghostPoints: BeatPoint[] | undefined;
};

function sortByBeat(points: readonly BeatPoint[]): BeatPoint[] {
    return [...points].sort((left, right) => left.beat - right.beat);
}

function extractLaneMetadata(lane: GlueAutomationLane): Record<string, unknown> {
    const {
        id: _id,
        clipId: _clipId,
        points: _points,
        objects: _objects,
        trimPoints: _trimPoints,
        ghostPoints: _ghostPoints,
        ...rest
    } = lane;
    return rest;
}

function appendOptionalPoints(
    existing: BeatPoint[] | undefined,
    incoming: readonly BeatPoint[] | undefined
): BeatPoint[] | undefined {
    if (incoming === undefined) {
        return existing;
    }
    const merged = existing === undefined ? [...incoming] : [...existing, ...incoming];
    return sortByBeat(merged);
}

function sourceOrderIndex(lane: GlueAutomationLane, sortedSourceIds: readonly string[]): number {
    return lane.clipId === undefined ? -1 : sortedSourceIds.indexOf(lane.clipId);
}

function buildExpectedLaneGroups(
    lanes: readonly GlueAutomationLane[],
    sortedSourceIds: readonly string[]
): MergedLaneGroup[] {
    const ordered = lanes.toSorted(
        (left, right) => sourceOrderIndex(left, sortedSourceIds) - sourceOrderIndex(right, sortedSourceIds)
    );
    const byParameterId = new Map<string, MergedLaneGroup>();
    for (const lane of ordered) {
        const objects = lane.objects.filter(isRecord);
        const existing = byParameterId.get(lane.parameterId);
        if (!existing) {
            byParameterId.set(lane.parameterId, {
                metadata: extractLaneMetadata(lane),
                points: sortByBeat(lane.points),
                objects,
                trimPoints: lane.trimPoints === undefined ? undefined : sortByBeat(lane.trimPoints),
                ghostPoints: lane.ghostPoints === undefined ? undefined : sortByBeat(lane.ghostPoints),
            });
            continue;
        }
        existing.points = sortByBeat([...existing.points, ...lane.points]);
        existing.objects.push(...objects);
        existing.trimPoints = appendOptionalPoints(existing.trimPoints, lane.trimPoints);
        existing.ghostPoints = appendOptionalPoints(existing.ghostPoints, lane.ghostPoints);
    }
    return [...byParameterId.values()];
}

function migratedObjectsMatch(
    actual: readonly unknown[],
    expected: readonly Record<string, unknown>[],
    laneId: string
) {
    if (actual.length !== expected.length) {
        return false;
    }
    return actual.every((item, index) => {
        const target = expected[index];
        if (!isRecord(item) || !target || item.laneId !== laneId) {
            return false;
        }
        return valuesEqual(item, { ...target, laneId });
    });
}

function migratedLaneMatchesGroup(lane: GlueAutomationLane, group: MergedLaneGroup, gluedId: string): boolean {
    if (lane.clipId !== gluedId || !valuesEqual(extractLaneMetadata(lane), group.metadata)) {
        return false;
    }
    return (
        valuesEqual(lane.points, group.points) &&
        valuesEqual(lane.trimPoints, group.trimPoints) &&
        valuesEqual(lane.ghostPoints, group.ghostPoints) &&
        migratedObjectsMatch(lane.objects, group.objects, lane.id)
    );
}

export function glueAutomationLanesTransitionMatches(
    before: ClipGlueActionSnapshot,
    after: ClipGlueActionSnapshot,
    sortedSourceIds: readonly string[],
    gluedId: string
): boolean {
    const groups = buildExpectedLaneGroups(before.clipAutomationLanes, sortedSourceIds);
    if (after.clipAutomationLanes.length !== groups.length) {
        return false;
    }
    const beforeLaneIds = new Set(before.clipAutomationLanes.map((lane) => lane.id));
    const afterLaneIds = new Set<string>();
    for (const [index, lane] of after.clipAutomationLanes.entries()) {
        const group = groups[index];
        if (!group || lane.id.length === 0 || beforeLaneIds.has(lane.id) || afterLaneIds.has(lane.id)) {
            return false;
        }
        if (!migratedLaneMatchesGroup(lane, group, gluedId)) {
            return false;
        }
        afterLaneIds.add(lane.id);
    }
    return true;
}

export function glueMidiTransitionMatches(
    before: ClipGlueActionSnapshot,
    after: ClipGlueActionSnapshot,
    sortedClips: readonly ClipGlueActionSnapshot['clips'][number][],
    gluedId: string
): boolean {
    const clips: Clip[] = [];
    for (const clip of sortedClips) {
        if (!isExactClipSnapshot(clip, clip.id, before.trackId)) {
            return false;
        }
        clips.push(clip);
    }
    const firstSource = clips[0];
    if (!firstSource) {
        return false;
    }
    return isValidMidiClipGlueTransition({
        sources: getMidiClipGlueSources({ clips, gluedStartBeat: firstSource.startBeat }),
        targetClipId: gluedId,
        before: before.midi,
        after: after.midi,
    });
}
