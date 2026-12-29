import {
    hasValidAudioPassOrigin,
    hasValidAudioSourceState,
    hasValidAudioSourceTiles,
    isAudioSourceSnapshot,
    isAudioSourceTile,
    partitionAudioSourceTiles,
} from '#/utils/audioSourceTime';
import { compBaseGapWindows } from '#/utils/compBaseGapWindows';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { type TempoAudioSourcePromotionSnapshot } from '../events/tempoAudioSourceSnapshots';

type ClipValue = Record<string, unknown> & { id: string; trackId: string; startBeat: number; endBeat: number };
type Owner = {
    trackId: string;
    collection: 'active' | 'alternative';
    alternativeId: string;
    clipId: string;
    clip: ClipValue;
};
type TakeNeed = Owner & {
    laneId: string;
    takeId: string;
    take: Record<string, unknown>;
    depth: boolean;
    origin: boolean;
};
type RegionNeed = Owner & { laneId: string; takeId: string; startBeat: number; endBeat: number };
type GapNeed = Owner & { laneId: string; startBeat: number; endBeat: number };
type Requirements = { clips: Owner[]; takes: TakeNeed[]; regions: RegionNeed[]; gaps: GapNeed[] };

function finite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}
function identity(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}
function ranged(value: unknown): value is Record<string, unknown> & { startBeat: number; endBeat: number } {
    return (
        isRecord(value) &&
        finite(value.startBeat) &&
        finite(value.endBeat) &&
        value.startBeat >= 0 &&
        value.endBeat >= value.startBeat
    );
}
function ownerKey(owner: Pick<Owner, 'trackId' | 'collection' | 'alternativeId' | 'clipId'>): string {
    return JSON.stringify([owner.trackId, owner.collection, owner.alternativeId, owner.clipId]);
}
function pick(value: Record<string, unknown>, keys: readonly string[]) {
    return Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

function collectClipOwner(
    clip: unknown,
    trackId: string,
    collection: { collection: 'active' | 'alternative'; alternativeId: unknown },
    owners: Owner[],
    keys: Set<string>,
    required: Map<string, Owner>
): boolean {
    if (!isRecord(clip)) {
        return false;
    }
    if (clip.type !== 'audio') {
        return true;
    }
    if (
        !identity(collection.alternativeId) ||
        !identity(clip.id) ||
        clip.trackId !== trackId ||
        !ranged(clip) ||
        !hasValidAudioSourceState(clip) ||
        ['audioOffsetBeats', 'loopLength', 'loopOriginBeat', 'stretchRatio'].some(
            (field) => clip[field] !== undefined && !finite(clip[field])
        ) ||
        (clip.loopEnabled !== undefined && typeof clip.loopEnabled !== 'boolean') ||
        ['audioBufferId', 'assetHash'].some((field) => clip[field] !== undefined && typeof clip[field] !== 'string')
    ) {
        return false;
    }
    const value: ClipValue = {
        ...clip,
        id: clip.id,
        trackId,
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
    };
    const owner: Owner = {
        trackId,
        collection: collection.collection,
        alternativeId: collection.alternativeId,
        clipId: clip.id,
        clip: value,
    };
    const key = ownerKey(owner);
    if (keys.has(key)) {
        return false;
    }
    keys.add(key);
    owners.push(owner);
    if (
        clip.audioOffsetSeconds === undefined ||
        clip.audioUnwrappedOffsetSeconds === undefined ||
        (clip.loopEnabled &&
            ['audioLoopStartSeconds', 'audioLoopPassEntrySeconds', 'audioLoopPassOriginBeat'].some(
                (field) => clip[field] === undefined
            ))
    ) {
        required.set(key, owner);
    }
    return true;
}

function collectTrackOwner(track: unknown, owners: Owner[], keys: Set<string>, required: Map<string, Owner>): boolean {
    if (!isRecord(track) || !identity(track.id) || !Array.isArray(track.clips) || !Array.isArray(track.alternatives)) {
        return false;
    }
    const collections = [
        { collection: 'active' as const, alternativeId: track.activeAlternativeId, clips: track.clips },
    ];
    const inactive: { collection: 'alternative'; alternativeId: unknown; clips: unknown[] }[] = [];
    for (const alternative of track.alternatives) {
        if (!isRecord(alternative) || !identity(alternative.id) || !Array.isArray(alternative.clips)) {
            return false;
        }
        if (alternative.id !== track.activeAlternativeId) {
            inactive.push({ collection: 'alternative', alternativeId: alternative.id, clips: alternative.clips });
        }
    }
    for (const collection of [...collections, ...inactive]) {
        for (const clip of collection.clips) {
            if (!collectClipOwner(clip, track.id, collection, owners, keys, required)) {
                return false;
            }
        }
    }
    return true;
}

function collectTrackOwners(
    rawTracks: unknown[],
    owners: Owner[],
    keys: Set<string>,
    required: Map<string, Owner>
): boolean {
    for (const track of rawTracks) {
        if (!collectTrackOwner(track, owners, keys, required)) {
            return false;
        }
    }
    return true;
}

function validTakeSource(take: Record<string, unknown>): boolean {
    return !(
        !ranged(take) ||
        !hasValidAudioPassOrigin(take) ||
        ['sourceOffsetBeats', 'sourceOffsetSeconds', 'passDepthSeconds'].some((field) => {
            const value = take[field];
            return value !== undefined && (!finite(value) || value < 0);
        }) ||
        ['passAnchorSeconds', 'passSourceEndSeconds'].some(
            (field) => take[field] !== undefined && !finite(take[field])
        ) ||
        (take.passAnchorSeconds === undefined) !== (take.passDepthSeconds === undefined) ||
        (take.passAnchorSeconds !== undefined && take.sourceOffsetBeats === undefined) ||
        (take.passSourceEndSeconds !== undefined &&
            (!finite(take.passSourceEndSeconds) ||
                !finite(take.passDepthSeconds) ||
                take.passSourceEndSeconds <= take.passDepthSeconds))
    );
}

function collectLaneTakes(
    rawTakes: unknown[],
    laneId: string,
    laneOwners: Owner[],
    takeOwners: Map<string, Owner>,
    takes: Map<string, Record<string, unknown>>,
    required: Map<string, Owner>,
    result: Requirements
): boolean {
    for (const take of rawTakes) {
        if (!isRecord(take) || !identity(take.id) || !identity(take.clipId) || takes.has(take.id)) {
            return false;
        }
        takes.set(take.id, take);
        const matches = laneOwners.filter((owner) => owner.clipId === take.clipId);
        if (matches.length > 1) {
            return false;
        }
        const owner = matches[0];
        if (!owner) {
            continue;
        }
        if (!validTakeSource(take)) {
            return false;
        }
        takeOwners.set(take.id, owner);
        const depth = take.sourceOffsetBeats !== undefined && take.sourceOffsetSeconds === undefined;
        const origin = take.passAnchorSeconds !== undefined && take.passOriginBeat === undefined;
        if (depth || origin) {
            required.set(ownerKey(owner), owner);
            result.takes.push({ ...owner, laneId, takeId: take.id, take, depth, origin });
        }
    }
    return true;
}

function collectLaneRegions(
    rawRegions: unknown[],
    laneId: string,
    takeOwners: Map<string, Owner>,
    takes: Map<string, Record<string, unknown>>,
    required: Map<string, Owner>,
    result: Requirements
): { startBeat: number; endBeat: number }[] | null {
    const regions: { startBeat: number; endBeat: number }[] = [];
    let previous = -Infinity;
    for (const region of rawRegions) {
        if (
            !ranged(region) ||
            !identity(region.takeId) ||
            region.startBeat < previous ||
            (region.audioSource !== undefined && !isAudioSourceSnapshot(region.audioSource))
        ) {
            return null;
        }
        previous = region.endBeat;
        regions.push({ startBeat: region.startBeat, endBeat: region.endBeat });
        const owner = takeOwners.get(region.takeId);
        const take = takes.get(region.takeId);
        if (
            !owner ||
            !take ||
            take.passAnchorSeconds !== undefined ||
            region.audioSource !== undefined ||
            Math.max(region.startBeat, owner.clip.startBeat) >= Math.min(region.endBeat, owner.clip.endBeat)
        ) {
            continue;
        }
        required.set(ownerKey(owner), owner);
        result.regions.push({
            ...owner,
            laneId,
            takeId: region.takeId,
            startBeat: region.startBeat,
            endBeat: region.endBeat,
        });
    }
    return regions;
}

function resolveEffectiveTakeSpans(
    takes: readonly unknown[],
    regions: { startBeat: number; endBeat: number }[],
    takeOwners: ReadonlyMap<string, Owner>,
    owner: Owner
): { startBeat: number; endBeat: number }[] {
    if (regions.length > 0) {
        return regions;
    }
    const selectedTakes = takes.filter(
        (take): take is Record<string, unknown> & { id: string; startBeat: number; endBeat: number } => {
            if (
                !isRecord(take) ||
                take.selected !== true ||
                !identity(take.id) ||
                !ranged(take) ||
                take.endBeat <= take.startBeat
            ) {
                return false;
            }
            const takeOwner = takeOwners.get(take.id);
            if (!takeOwner) {
                return false;
            }
            return (
                takeOwner.collection === owner.collection &&
                takeOwner.alternativeId === owner.alternativeId &&
                takeOwner.clip.startBeat < take.endBeat &&
                takeOwner.clip.endBeat > take.startBeat
            );
        }
    );
    const spans: { startBeat: number; endBeat: number }[] = [];
    for (const take of selectedTakes) {
        const takeOwner = takeOwners.get(take.id);
        if (!takeOwner) {
            continue;
        }
        const startBeat = Math.max(take.startBeat, takeOwner.clip.startBeat);
        const endBeat = Math.min(take.endBeat, takeOwner.clip.endBeat);
        if (startBeat >= endBeat) {
            continue;
        }
        spans.push({ startBeat, endBeat });
    }
    return spans.sort((a, b) => a.startBeat - b.startBeat);
}

function collectLaneRequirement(
    lane: unknown,
    laneIds: Set<string>,
    owners: Owner[],
    required: Map<string, Owner>,
    result: Requirements
): boolean {
    if (
        !isRecord(lane) ||
        !identity(lane.id) ||
        !identity(lane.trackId) ||
        !Array.isArray(lane.takes) ||
        !Array.isArray(lane.activeCompRegions) ||
        laneIds.has(lane.id)
    ) {
        return false;
    }
    laneIds.add(lane.id);
    const laneOwners = owners.filter((owner) => owner.trackId === lane.trackId);
    const takeOwners = new Map<string, Owner>();
    const takes = new Map<string, Record<string, unknown>>();
    if (!collectLaneTakes(lane.takes, lane.id, laneOwners, takeOwners, takes, required, result)) {
        return false;
    }
    const regions = collectLaneRegions(lane.activeCompRegions, lane.id, takeOwners, takes, required, result);
    if (!regions) {
        return false;
    }
    const tiles = lane.baseGapAudioSources ?? [];
    if (!Array.isArray(tiles) || !tiles.every(isAudioSourceTile) || !hasValidAudioSourceTiles(tiles)) {
        return false;
    }
    for (const owner of laneOwners) {
        const effectiveSpans = resolveEffectiveTakeSpans(lane.takes, regions, takeOwners, owner);
        if (effectiveSpans.length === 0 && tiles.length === 0) {
            continue;
        }
        for (const gap of compBaseGapWindows(owner.clip, effectiveSpans)) {
            for (const window of partitionAudioSourceTiles(owner.clipId, gap.startBeat, gap.endBeat, tiles)) {
                if (!window.audioSource) {
                    required.set(ownerKey(owner), owner);
                    result.gaps.push({
                        ...owner,
                        laneId: lane.id,
                        startBeat: window.startBeat,
                        endBeat: window.endBeat,
                    });
                }
            }
        }
    }
    return true;
}

function collectLaneRequirements(
    rawLanes: unknown[],
    owners: Owner[],
    required: Map<string, Owner>,
    result: Requirements
): boolean {
    const laneIds = new Set<string>();
    for (const lane of rawLanes) {
        if (!collectLaneRequirement(lane, laneIds, owners, required, result)) {
            return false;
        }
    }
    return true;
}

/** One clock-free classifier serves the producer and raw read-set guard.
 * It names required captures, never calculates a source time or supplies history. */
export function getTempoAudioSourceRequirements(document: Readonly<Record<string, unknown>>): Requirements | null {
    if (
        (document.tracks !== undefined && !isRecord(document.tracks)) ||
        (document.takeLanes !== undefined && !isRecord(document.takeLanes))
    ) {
        return null;
    }
    const rawTracks = isRecord(document.tracks) ? document.tracks.tracks : [];
    const rawLanes = isRecord(document.takeLanes) ? document.takeLanes.lanes : [];
    if (!Array.isArray(rawTracks) || !Array.isArray(rawLanes)) {
        return null;
    }
    const result: Requirements = { clips: [], takes: [], regions: [], gaps: [] };
    const required = new Map<string, Owner>();
    const owners: Owner[] = [];
    const keys = new Set<string>();
    if (!collectTrackOwners(rawTracks, owners, keys, required)) {
        return null;
    }
    if (!collectLaneRequirements(rawLanes, owners, required, result)) {
        return null;
    }
    result.clips = [...required.values()];
    return result;
}

const clipFields = [
    'audioOffsetSeconds',
    'audioUnwrappedOffsetSeconds',
    'audioLoopStartSeconds',
    'audioLoopPassEntrySeconds',
    'audioLoopPassOriginBeat',
];
const clipInputs = [
    'startBeat',
    'endBeat',
    'audioBufferId',
    'assetHash',
    'audioOffsetBeats',
    'loopEnabled',
    'loopLength',
    'loopOriginBeat',
    'stretchMode',
    'stretchRatio',
];
const takeFields = ['sourceOffsetSeconds', 'passOriginBeat', 'passOriginSourceSeconds'];
const takeInputs = [
    'startBeat',
    'endBeat',
    'sourceOffsetBeats',
    'passAnchorSeconds',
    'passDepthSeconds',
    'passSourceEndSeconds',
];

type ClipDelta = TempoAudioSourcePromotionSnapshot['clips'][number];

function clipCoverageMatches(neededOwners: Owner[], deltas: readonly ClipDelta[]): boolean {
    if (neededOwners.length === 0) {
        return true;
    }
    const candidates = new Map<string, ClipDelta[]>();
    for (const [index, delta] of deltas.entries()) {
        // Array.some skips sparse slots; entries yields them.
        if (!(index in deltas)) {
            continue;
        }
        const key = ownerKey(delta);
        const existing = candidates.get(key);
        if (existing) {
            existing.push(delta);
        } else {
            candidates.set(key, [delta]);
        }
    }
    return neededOwners.every(
        (owner) =>
            candidates
                .get(ownerKey(owner))
                ?.some(
                    (delta) =>
                        valuesEqual(pick(owner.clip, clipInputs), delta.inputs) &&
                        (valuesEqual(pick(owner.clip, clipFields), delta.before) ||
                            valuesEqual(pick(owner.clip, clipFields), delta.after))
                ) ?? false
    );
}

/** Completeness is a read-set guard. Existing per-owner guards authorize writes. */
export function tempoAudioSourceCoverageMatches(
    document: Readonly<Record<string, unknown>>,
    promotion?: TempoAudioSourcePromotionSnapshot
): boolean {
    const needed = getTempoAudioSourceRequirements(document);
    if (!needed) {
        return false;
    }
    if (!promotion) {
        return needed.clips.length + needed.takes.length + needed.regions.length + needed.gaps.length === 0;
    }
    return (
        clipCoverageMatches(needed.clips, promotion.clips) &&
        needed.takes.every((owner) =>
            promotion.takes.some(
                (delta) =>
                    delta.trackId === owner.trackId &&
                    delta.laneId === owner.laneId &&
                    delta.takeId === owner.takeId &&
                    delta.clipId === owner.clipId &&
                    valuesEqual(pick(owner.take, takeInputs), delta.inputs) &&
                    (valuesEqual(pick(owner.take, takeFields), delta.before) ||
                        valuesEqual(pick(owner.take, takeFields), delta.after))
            )
        ) &&
        needed.regions.every((owner) =>
            promotion.regions.some(
                (delta) =>
                    delta.trackId === owner.trackId &&
                    delta.laneId === owner.laneId &&
                    delta.takeId === owner.takeId &&
                    delta.clipId === owner.clipId &&
                    delta.startBeat === owner.startBeat &&
                    delta.endBeat === owner.endBeat
            )
        ) &&
        needed.gaps.every((owner) =>
            promotion.gaps.some(
                (delta) =>
                    delta.trackId === owner.trackId &&
                    delta.laneId === owner.laneId &&
                    delta.clipId === owner.clipId &&
                    delta.startBeat === owner.startBeat &&
                    delta.endBeat === owner.endBeat
            )
        )
    );
}
