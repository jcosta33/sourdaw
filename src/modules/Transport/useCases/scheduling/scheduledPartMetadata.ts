import { getCompensationDelay } from '#/modules/AudioEngine/useCases';

import { scheduledAudioPartIdentity, type PartProgramme, type ResolvedAudioPart } from './scheduledAudioPartIdentity';

const { audioPartKey } = scheduledAudioPartIdentity;

export type ScheduledPartSpan = { startBeat: number; endBeat: number };

export type ScheduledPartMeta = ScheduledPartSpan & {
    trackId: string;
    clipId: string;
    partKey: string;
    bufferId: string;
    buffer: AudioBuffer;
    compensation: number;
    regionStartBeat: number;
    regionEndBeat: number;
    programme: PartProgramme;
};

export type ScheduledPartRecord = ScheduledPartMeta & { scheduledKeys: Set<string> };
export type ScheduledPartMetadataSnapshot = {
    records: Map<string, ScheduledPartRecord>;
    trackReturns: Set<string>;
};

let scheduledPartMetadataBySet = new WeakMap<Set<string>, Map<string, ScheduledPartRecord>>();
let scheduledTrackReturnsBySet = new WeakMap<Set<string>, Set<string>>();
let scheduledPartSetSizes = new WeakMap<Set<string>, number>();

function recordScheduledPartKey(
    scheduledAudioClipsSet: Set<string>,
    scheduledKey: string,
    meta: ScheduledPartMeta
): void {
    let metadata = scheduledPartMetadataBySet.get(scheduledAudioClipsSet);
    if (!metadata) {
        metadata = new Map();
        scheduledPartMetadataBySet.set(scheduledAudioClipsSet, metadata);
    }
    let record = metadata.get(meta.partKey);
    if (!record) {
        record = { ...meta, scheduledKeys: new Set<string>() };
        metadata.set(meta.partKey, record);
    } else {
        Object.assign(record, meta);
    }
    record.scheduledKeys.add(scheduledKey);
    scheduledPartSetSizes.set(scheduledAudioClipsSet, scheduledAudioClipsSet.size);
}

function clearScheduledPartMetadata(scheduledAudioClipsSet: Set<string>): void {
    scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
    scheduledTrackReturnsBySet.delete(scheduledAudioClipsSet);
    scheduledPartSetSizes.delete(scheduledAudioClipsSet);
}

/**
 * The one authoritative scheduled-key removal: the key leaves its dedup Set and
 * every metadata record that named it, and a record whose last key is gone is
 * dropped with the AudioBuffer and programme snapshot it pinned. The separate
 * track-return Set is deliberately untouched.
 */
function forgetScheduledAudioKey(scheduledAudioClipsSet: Set<string>, scheduledKey: string): void {
    scheduledAudioClipsSet.delete(scheduledKey);
    const metadata = scheduledPartMetadataBySet.get(scheduledAudioClipsSet);
    if (!metadata) {
        return;
    }
    for (const [partKey, record] of metadata) {
        if (!record.scheduledKeys.delete(scheduledKey)) {
            continue;
        }
        if (record.scheduledKeys.size === 0) {
            metadata.delete(partKey);
        }
    }
    if (metadata.size === 0) {
        scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
    }
}

function resetScheduledPartMetadata(): void {
    scheduledPartMetadataBySet = new WeakMap();
    scheduledTrackReturnsBySet = new WeakMap();
    scheduledPartSetSizes = new WeakMap();
}

function rememberScheduledTrackReturn(scheduledAudioClipsSet: Set<string>, trackId: string): void {
    let trackReturns = scheduledTrackReturnsBySet.get(scheduledAudioClipsSet);
    if (!trackReturns) {
        trackReturns = new Set();
        scheduledTrackReturnsBySet.set(scheduledAudioClipsSet, trackReturns);
    }
    trackReturns.add(trackId);
}

function retainedScheduledKeys(record: ScheduledPartRecord, scheduledAudioClipsSet: Set<string>): Set<string> | null {
    const scheduledKeys = new Set<string>();
    for (const scheduledKey of record.scheduledKeys) {
        if (scheduledAudioClipsSet.has(scheduledKey)) {
            scheduledKeys.add(scheduledKey);
        }
    }
    return scheduledKeys.size === 0 ? null : scheduledKeys;
}

function hasRecordedScheduledState(
    metadata: Map<string, ScheduledPartRecord> | undefined,
    trackReturns: Set<string> | undefined
): boolean {
    const hasMetadata = metadata !== undefined && metadata.size > 0;
    const hasTrackReturns = trackReturns !== undefined && trackReturns.size > 0;
    return hasMetadata || hasTrackReturns;
}

function snapshotScheduledPartMetadata(
    scheduledAudioClipsSet: Set<string> | undefined
): ScheduledPartMetadataSnapshot | undefined {
    if (!scheduledAudioClipsSet) {
        return undefined;
    }
    const metadata = scheduledPartMetadataBySet.get(scheduledAudioClipsSet);
    const trackReturns = scheduledTrackReturnsBySet.get(scheduledAudioClipsSet);
    if (!hasRecordedScheduledState(metadata, trackReturns)) {
        return undefined;
    }
    const records: Map<string, ScheduledPartRecord> = new Map();
    if (metadata) {
        for (const [partKey, record] of metadata) {
            const scheduledKeys = retainedScheduledKeys(record, scheduledAudioClipsSet);
            if (!scheduledKeys) {
                continue;
            }
            records.set(partKey, { ...record, scheduledKeys });
        }
    }
    const snapshotReturns = new Set(trackReturns);
    if (records.size === 0 && snapshotReturns.size === 0) {
        return undefined;
    }
    return { records, trackReturns: snapshotReturns };
}

function restoreScheduledPartMetadata(
    scheduledAudioClipsSet: Set<string> | undefined,
    snapshot: ScheduledPartMetadataSnapshot | undefined
): void {
    if (!scheduledAudioClipsSet) {
        return;
    }
    if (!snapshot) {
        scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
        scheduledTrackReturnsBySet.delete(scheduledAudioClipsSet);
        scheduledPartSetSizes.delete(scheduledAudioClipsSet);
        return;
    }
    const records: Map<string, ScheduledPartRecord> = new Map();
    for (const [partKey, record] of snapshot.records) {
        const scheduledKeys = retainedScheduledKeys(record, scheduledAudioClipsSet);
        if (!scheduledKeys) {
            continue;
        }
        records.set(partKey, { ...record, scheduledKeys });
    }
    if (records.size > 0) {
        scheduledPartMetadataBySet.set(scheduledAudioClipsSet, records);
    } else {
        scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
    }
    if (snapshot.trackReturns.size > 0) {
        scheduledTrackReturnsBySet.set(scheduledAudioClipsSet, new Set(snapshot.trackReturns));
    } else {
        scheduledTrackReturnsBySet.delete(scheduledAudioClipsSet);
    }
    scheduledPartSetSizes.set(scheduledAudioClipsSet, scheduledAudioClipsSet.size);
}

function scheduledPartMetadataCount(scheduledAudioClipsSet: Set<string>): number {
    return scheduledPartMetadataBySet.get(scheduledAudioClipsSet)?.size ?? 0;
}

function compensationAt(compensationByTrack: Map<string, number>, trackId: string): number {
    let compensation = compensationByTrack.get(trackId);
    if (compensation === undefined) {
        compensation = getCompensationDelay(trackId);
        compensationByTrack.set(trackId, compensation);
    }
    return compensation;
}

function partKeyForPass(
    part: ResolvedAudioPart,
    bufferId: string,
    partKeysByPart: WeakMap<ResolvedAudioPart, string>
): string {
    let key = partKeysByPart.get(part);
    if (key === undefined) {
        key = audioPartKey(part, bufferId);
        partKeysByPart.set(part, key);
    }
    return key;
}

function forgetMissingScheduledKeys(record: ScheduledPartRecord, scheduledAudioClipsSet: Set<string>): void {
    for (const scheduledKey of record.scheduledKeys) {
        if (!scheduledAudioClipsSet.has(scheduledKey)) {
            record.scheduledKeys.delete(scheduledKey);
        }
    }
}

function retainOwnedScheduledKeys(
    record: ScheduledPartRecord,
    scheduledAudioClipsSet: Set<string>,
    ownedScheduledKeys: ReadonlySet<string>
): boolean {
    let retained = false;
    for (const scheduledKey of [...record.scheduledKeys]) {
        if (ownedScheduledKeys.has(scheduledKey)) {
            retained = true;
            continue;
        }
        forgetScheduledAudioKey(scheduledAudioClipsSet, scheduledKey);
    }
    return retained;
}

export type CandidatePart = { trackId: string; part: ResolvedAudioPart };
export type SchedulableAudioTrack = { track: { id: string }; parts: readonly ResolvedAudioPart[] };

const NO_REENTERED_TRACKS: ReadonlySet<string> = new Set();

/**
 * Tracks whose last return is pending and which this pass can sound. Peeking
 * never consumes: a track that emits nothing, or a pass that throws, keeps its
 * pending return for a later pass.
 */
function peekReenteredTrackIds(
    scheduledAudioClipsSet: Set<string>,
    audioTracks: readonly SchedulableAudioTrack[]
): ReadonlySet<string> {
    const trackReturns = scheduledTrackReturnsBySet.get(scheduledAudioClipsSet);
    if (!trackReturns || trackReturns.size === 0) {
        return NO_REENTERED_TRACKS;
    }
    const scheduledTrackIds = new Set(audioTracks.map(({ track }) => track.id));
    const reenteredTrackIds = new Set<string>();
    for (const trackId of trackReturns) {
        if (scheduledTrackIds.has(trackId)) {
            reenteredTrackIds.add(trackId);
        }
    }
    return reenteredTrackIds;
}

function consumeReenteredTrackIds(scheduledAudioClipsSet: Set<string>, trackIds: ReadonlySet<string>): void {
    if (trackIds.size === 0) {
        return;
    }
    const trackReturns = scheduledTrackReturnsBySet.get(scheduledAudioClipsSet);
    if (!trackReturns) {
        return;
    }
    for (const trackId of trackIds) {
        trackReturns.delete(trackId);
    }
    if (trackReturns.size === 0) {
        scheduledTrackReturnsBySet.delete(scheduledAudioClipsSet);
    }
}

export type ScheduledPartRetirement = {
    entries(): IterableIterator<[string, ScheduledPartRecord]>;
    deleteRecord(partKey: string): void;
    finish(): void;
};

/**
 * Open one retirement pass over the metadata that names a dedup Set. Records
 * stay private to this module; the pass iterates the live records, drops the
 * ones it supersedes and closes by remembering the Set size the next pass
 * compares against.
 */
function openScheduledPartRetirement(scheduledAudioClipsSet: Set<string>): ScheduledPartRetirement | null {
    const metadata = scheduledPartMetadataBySet.get(scheduledAudioClipsSet);
    if (!metadata || metadata.size === 0) {
        return null;
    }
    if (scheduledAudioClipsSet.size === 0) {
        scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
        return null;
    }
    return {
        entries: () => metadata.entries(),
        deleteRecord: (partKey) => {
            metadata.delete(partKey);
        },
        finish: () => {
            if (metadata.size === 0) {
                scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
            }
            scheduledPartSetSizes.set(scheduledAudioClipsSet, scheduledAudioClipsSet.size);
        },
    };
}

/** The recorded Set size no longer matches: this pass must prune keys that left the Set. */
function scheduledPartSetSizeDiffers(scheduledAudioClipsSet: Set<string>): boolean {
    return scheduledPartSetSizes.get(scheduledAudioClipsSet) !== scheduledAudioClipsSet.size;
}

export const scheduledPartMetadata = {
    recordScheduledPartKey,
    clearScheduledPartMetadata,
    forgetScheduledAudioKey,
    resetScheduledPartMetadata,
    rememberScheduledTrackReturn,
    snapshotScheduledPartMetadata,
    restoreScheduledPartMetadata,
    scheduledPartMetadataCount,
    compensationAt,
    partKeyForPass,
    forgetMissingScheduledKeys,
    retainOwnedScheduledKeys,
    peekReenteredTrackIds,
    consumeReenteredTrackIds,
    openScheduledPartRetirement,
    scheduledPartSetSizeDiffers,
};
