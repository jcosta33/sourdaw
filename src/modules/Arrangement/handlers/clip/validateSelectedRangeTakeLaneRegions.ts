import { isRecord, valuesEqual } from '#/utils/structuralEquality';

export type DeleteRange = { startBeat: number; endBeat: number };

export function mapClipIdByTakeId(takes: readonly unknown[]): Map<string, string> | null {
    const clipIdByTakeId = new Map<string, string>();
    for (const take of takes) {
        if (!isRecord(take) || typeof take.id !== 'string' || typeof take.clipId !== 'string') {
            return null;
        }
        if (clipIdByTakeId.has(take.id)) {
            return null;
        }
        clipIdByTakeId.set(take.id, take.clipId);
    }
    return clipIdByTakeId;
}

function retiredTakeIdsTouchOnlySelected(
    retiredTakeIds: unknown,
    laneTakes: readonly unknown[],
    selectedClipIds: ReadonlySet<string>
): boolean {
    const clipIdByTakeId = mapClipIdByTakeId(laneTakes);
    if (!clipIdByTakeId) {
        return false;
    }
    if (retiredTakeIds === undefined) {
        return true;
    }
    if (!Array.isArray(retiredTakeIds)) {
        return false;
    }
    return retiredTakeIds.every((takeId) => {
        if (typeof takeId !== 'string') {
            return false;
        }
        const clipId = clipIdByTakeId.get(takeId);
        return clipId !== undefined && selectedClipIds.has(clipId);
    });
}

export function retiredLaneTouchesOnlySelected(retired: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    if (
        !isRecord(retired) ||
        !isRecord(retired.lane) ||
        typeof retired.lane.id !== 'string' ||
        typeof retired.lane.trackId !== 'string' ||
        !Array.isArray(retired.lane.takes)
    ) {
        return false;
    }
    if (retired.retiredBaseGapAudioSources !== undefined) {
        if (
            !Array.isArray(retired.retiredBaseGapAudioSources) ||
            !retired.retiredBaseGapAudioSources.every(
                (tile) => isRecord(tile) && typeof tile.clipId === 'string' && selectedClipIds.has(tile.clipId)
            )
        ) {
            return false;
        }
    }
    return retiredTakeIdsTouchOnlySelected(retired.retiredTakeIds, retired.lane.takes, selectedClipIds);
}

function unselectedClipRecordsMatch(before: unknown, after: unknown, selectedClipIds: ReadonlySet<string>): boolean {
    if (!Array.isArray(before) || !Array.isArray(after)) {
        return false;
    }
    const isValidEntry = (entry: unknown): entry is Record<string, unknown> =>
        isRecord(entry) && typeof entry.clipId === 'string';
    if (!before.every(isValidEntry) || !after.every(isValidEntry)) {
        return false;
    }
    const keepUnselected = (entries: readonly Record<string, unknown>[]) =>
        entries.filter((entry) => typeof entry.clipId === 'string' && !selectedClipIds.has(entry.clipId));
    return valuesEqual(keepUnselected(before), keepUnselected(after));
}

function trimmedRegionsForDelete(
    region: Record<string, unknown>,
    range: DeleteRange
): Record<string, unknown>[] | null {
    const { startBeat, endBeat } = region;
    if (
        typeof startBeat !== 'number' ||
        typeof endBeat !== 'number' ||
        !Number.isFinite(startBeat) ||
        !Number.isFinite(endBeat) ||
        endBeat <= startBeat
    ) {
        return null;
    }
    if (endBeat <= range.startBeat || startBeat >= range.endBeat) {
        return [region];
    }
    const trimmed: Record<string, unknown>[] = [];
    if (startBeat < range.startBeat) {
        trimmed.push({ ...region, endBeat: range.startBeat });
    }
    if (endBeat > range.endBeat) {
        trimmed.push({ ...region, startBeat: range.endBeat });
    }
    return trimmed;
}

type TakeClipMaps = {
    readonly before: ReadonlyMap<string, string>;
    readonly after: ReadonlyMap<string, string>;
};

function readTakeClipMaps(takesBefore: unknown, takesAfter: unknown): TakeClipMaps | null {
    if (!Array.isArray(takesBefore) || !Array.isArray(takesAfter)) {
        return null;
    }
    const before = mapClipIdByTakeId(takesBefore);
    const after = mapClipIdByTakeId(takesAfter);
    if (before === null || after === null) {
        return null;
    }
    return { before, after };
}

type UnselectedRegionPartition = {
    readonly matched: Record<string, unknown>[];
    readonly withoutTake: Record<string, unknown>[];
};

type ExpectedUnselectedRegionsInput = {
    readonly regionsBefore: readonly unknown[];
    readonly clipIdByTakeId: ReadonlyMap<string, string>;
    readonly selectedClipIds: ReadonlySet<string>;
    readonly range: DeleteRange;
};

function collectExpectedUnselectedRegions(input: ExpectedUnselectedRegionsInput): UnselectedRegionPartition | null {
    const matched: Record<string, unknown>[] = [];
    const withoutTake: Record<string, unknown>[] = [];
    for (const region of input.regionsBefore) {
        if (!isRecord(region) || typeof region.takeId !== 'string') {
            return null;
        }
        const clipId = input.clipIdByTakeId.get(region.takeId);
        if (clipId === undefined) {
            withoutTake.push(region);
            continue;
        }
        if (input.selectedClipIds.has(clipId)) {
            continue;
        }
        const trimmed = trimmedRegionsForDelete(region, input.range);
        if (trimmed === null) {
            return null;
        }
        matched.push(...trimmed);
    }
    return { matched, withoutTake };
}

type ActualUnselectedRegionsInput = {
    readonly regionsAfter: readonly unknown[];
    readonly clipIdByTakeId: ReadonlyMap<string, string>;
    readonly selectedClipIds: ReadonlySet<string>;
};

function collectActualUnselectedRegions(input: ActualUnselectedRegionsInput): UnselectedRegionPartition | null {
    const matched: Record<string, unknown>[] = [];
    const withoutTake: Record<string, unknown>[] = [];
    for (const region of input.regionsAfter) {
        if (!isRecord(region) || typeof region.takeId !== 'string') {
            return null;
        }
        const clipId = input.clipIdByTakeId.get(region.takeId);
        if (clipId === undefined) {
            withoutTake.push(region);
            continue;
        }
        if (!input.selectedClipIds.has(clipId)) {
            matched.push(region);
        }
    }
    return { matched, withoutTake };
}

function regionsWithoutTakeArePreserved(
    regionsWithoutTake: readonly Record<string, unknown>[],
    otherRegions: readonly unknown[]
): boolean {
    return regionsWithoutTake.every((region) => otherRegions.some((other) => valuesEqual(region, other)));
}

type UnselectedRegionLawInput = {
    readonly regionsBefore: unknown;
    readonly regionsAfter: unknown;
    readonly takesBefore: unknown;
    readonly takesAfter: unknown;
    readonly selectedClipIds: ReadonlySet<string>;
    readonly range: DeleteRange;
};

/**
 * Selected-range deletion cuts in place and never shifts a surviving clip
 * window, so the capture's `rightSideUnmoved` is true on every selected lane.
 */
function unselectedRegionsFollowDeleteRangeLaw(input: UnselectedRegionLawInput): boolean {
    const { regionsBefore, regionsAfter, takesBefore, takesAfter, selectedClipIds, range } = input;
    if (!Array.isArray(regionsBefore) || !Array.isArray(regionsAfter)) {
        return false;
    }
    const maps = readTakeClipMaps(takesBefore, takesAfter);
    if (maps === null) {
        return false;
    }
    const expected = collectExpectedUnselectedRegions({
        regionsBefore,
        clipIdByTakeId: maps.before,
        selectedClipIds,
        range,
    });
    const actual = collectActualUnselectedRegions({
        regionsAfter,
        clipIdByTakeId: maps.after,
        selectedClipIds,
    });
    if (expected === null || actual === null) {
        return false;
    }
    if (!valuesEqual(expected.matched, actual.matched)) {
        return false;
    }
    return (
        regionsWithoutTakeArePreserved(expected.withoutTake, regionsAfter) &&
        regionsWithoutTakeArePreserved(actual.withoutTake, regionsBefore)
    );
}

function takesAreDistinctAndUnchanged(
    takesBefore: unknown,
    takesAfter: unknown,
    selectedClipIds: ReadonlySet<string>
): boolean {
    if (!Array.isArray(takesBefore) || !Array.isArray(takesAfter)) {
        return false;
    }
    if (mapClipIdByTakeId(takesBefore) === null || mapClipIdByTakeId(takesAfter) === null) {
        return false;
    }
    return unselectedClipRecordsMatch(takesBefore, takesAfter, selectedClipIds);
}

export function reKeyedLaneTouchesOnlySelected(
    transition: unknown,
    selectedTrackIds: ReadonlySet<string>,
    selectedClipIds: ReadonlySet<string>,
    range: DeleteRange
): boolean {
    const identity = readReKeyedLaneIdentity(transition);
    if (!identity || !selectedTrackIds.has(identity.trackId) || !isRecord(transition)) {
        return false;
    }
    return (
        takesAreDistinctAndUnchanged(transition.takesBefore, transition.takesAfter, selectedClipIds) &&
        unselectedRegionsFollowDeleteRangeLaw({
            regionsBefore: transition.regionsBefore,
            regionsAfter: transition.regionsAfter,
            takesBefore: transition.takesBefore,
            takesAfter: transition.takesAfter,
            selectedClipIds,
            range,
        }) &&
        unselectedClipRecordsMatch(
            transition.baseGapAudioSourcesBefore ?? [],
            transition.baseGapAudioSourcesAfter ?? [],
            selectedClipIds
        )
    );
}

export function readRetiredLaneIdentity(entry: unknown): { laneId: string; trackId: string } | null {
    if (!isRecord(entry) || !isRecord(entry.lane)) {
        return null;
    }
    if (typeof entry.lane.id !== 'string' || typeof entry.lane.trackId !== 'string') {
        return null;
    }
    return { laneId: entry.lane.id, trackId: entry.lane.trackId };
}

export function readReKeyedLaneIdentity(entry: unknown): { laneId: string; trackId: string } | null {
    if (!isRecord(entry) || typeof entry.laneId !== 'string' || typeof entry.trackId !== 'string') {
        return null;
    }
    return { laneId: entry.laneId, trackId: entry.trackId };
}

function collectUniqueLaneMaps(
    entries: readonly unknown[],
    readIdentity: (entry: unknown) => { laneId: string; trackId: string } | null
): { trackByLaneId: Map<string, string>; laneIdByTrack: Map<string, string> } | null {
    const trackByLaneId = new Map<string, string>();
    const laneIdByTrack = new Map<string, string>();
    for (const entry of entries) {
        const identity = readIdentity(entry);
        if (!identity || trackByLaneId.has(identity.laneId) || laneIdByTrack.has(identity.trackId)) {
            return null;
        }
        trackByLaneId.set(identity.laneId, identity.trackId);
        laneIdByTrack.set(identity.trackId, identity.laneId);
    }
    return { trackByLaneId, laneIdByTrack };
}

export function takeLaneIdentitiesConsistent(
    retiredLanes: readonly unknown[],
    reKeyedLanes: readonly unknown[]
): boolean {
    const retired = collectUniqueLaneMaps(retiredLanes, readRetiredLaneIdentity);
    const reKeyed = collectUniqueLaneMaps(reKeyedLanes, readReKeyedLaneIdentity);
    if (!retired || !reKeyed) {
        return false;
    }
    for (const [laneId, trackId] of reKeyed.trackByLaneId) {
        const retiredTrack = retired.trackByLaneId.get(laneId);
        const retiredLaneId = retired.laneIdByTrack.get(trackId);
        const idMismatch = retiredTrack !== undefined && retiredTrack !== trackId;
        const trackMismatch = retiredLaneId !== undefined && retiredLaneId !== laneId;
        if (idMismatch || trackMismatch) {
            return false;
        }
    }
    return true;
}
