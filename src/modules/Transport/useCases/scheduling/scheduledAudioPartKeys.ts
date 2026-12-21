import { gainEnvelopeStore } from '#/modules/Arrangement/stores';
import { getCachedAudioBuffer, getCompensationDelay } from '#/modules/AudioEngine/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type SourceWithFade } from '../../models/SourceWithFade';
import { cutSource } from '../playheadScheduler/cutSource';

import type { resolveClipsWithComping } from '#/modules/Arrangement/useCases';

export type ResolvedAudioPart = ReturnType<typeof resolveClipsWithComping>[number];

/** The resolved part an emitted source plays, its timeline span, and the dedup key its pass took. */
export type ScheduledPartTag = {
    trackId: string;
    clipId: string;
    partKey: string;
    scheduledKey: string;
    programme: ReturnType<typeof partProgramme>;
};

export type ScheduledPartSource = SourceWithFade & { scheduledPart?: ScheduledPartTag };

function playableAudioBufferId(part: ResolvedAudioPart): string | null {
    if (part.muted || part.type !== 'audio' || !part.audioBufferId) {
        return null;
    }
    return part.audioBufferId;
}

function partProgrammeSource(part: ResolvedAudioPart) {
    return [
        part.startBeat,
        part.endBeat,
        part.audioOffsetSeconds,
        part.audioOffsetBeats,
        part.audioUnwrappedOffsetSeconds,
        part.audioLoopStartSeconds,
        part.audioLoopPassEntrySeconds,
        part.audioLoopPassOriginBeat,
        part.loopEnabled,
        part.loopLength,
        part.loopOriginBeat,
        part.stretchMode,
        part.stretchRatio,
        part.gain,
        part.fadeInBeats,
        part.fadeOutBeats,
    ];
}

function partProgramme(part: ResolvedAudioPart) {
    const envelope = gainEnvelopeStore.value?.envelopes[part.id];
    const source = partProgrammeSource(part);
    if (!envelope) {
        return { source, envelope: null };
    }
    return {
        source,
        envelope: {
            enabled: envelope.enabled,
            points: envelope.points.map((point): [number, number] => [point.beatOffset, point.gainDb]),
        },
    };
}

function serializePartProgrammeKey(programme: ReturnType<typeof partProgramme>): string {
    const sourceKey = programme.source.map((value) => (value === undefined ? '' : String(value))).join('|');
    const envelopeKey = programme.envelope
        ? `${programme.envelope.enabled ? '1' : '0'}:${programme.envelope.points
              .map(([beatOffset, gainDb]) => `${beatOffset},${gainDb}`)
              .join(';')}`
        : 'none';
    return `${sourceKey}~${envelopeKey}`;
}

/**
 * A part's scheduling identity: its clip, its region, the media it reads
 * there, and every emission programme field (`partProgramme`, covering timing,
 * loop, stretch, gain, fades, and gain envelope). Dedup keys derived from this
 * key survive after an earlier source or loop iteration ends, so any edit to
 * those fields must produce a distinct key rather than colliding with a retired
 * dedup entry.
 */
function audioPartKey(
    part: ResolvedAudioPart,
    bufferId: string,
    programme: ReturnType<typeof partProgramme> = partProgramme(part)
): string {
    const entry =
        part.audioOffsetSeconds !== undefined ? `s${part.audioOffsetSeconds}` : `b${part.audioOffsetBeats ?? 0}`;
    return `${part.id}:${part.regionStartBeat}:${part.regionEndBeat}:${bufferId}:${entry}:${serializePartProgrammeKey(programme)}`;
}

function resolvesSamePart(parts: readonly ResolvedAudioPart[], tag: ScheduledPartTag): boolean {
    return parts.some((part) => {
        if (part.id !== tag.clipId) {
            return false;
        }
        const bufferId = playableAudioBufferId(part);
        if (bufferId === null) {
            return false;
        }
        const programme = partProgramme(part);
        return audioPartKey(part, bufferId, programme) === tag.partKey && valuesEqual(programme, tag.programme);
    });
}

/**
 * A comp, take, mute or clip edit reaches the scheduler only as this pass's
 * resolution. A source emitted for a part the resolution no longer holds, with
 * the same identity, is cut on the teardown ramp and its key dropped, so this
 * pass schedules what the edit made: a part sounding now rejoins mid-buffer
 * through the late branch, and a future part schedules fresh. Sources of
 * unchanged parts are left alone. Returns whether it cut anything.
 */
type CutSupersededPartsInput = {
    trackId: string;
    parts: readonly ResolvedAudioPart[];
    scheduledAudioClipsSet: Set<string>;
    activeAudioSources: AudioBufferSourceNode[];
    ctx: BaseAudioContext;
};

function cutSupersededParts(input: CutSupersededPartsInput): boolean {
    const { trackId, parts, scheduledAudioClipsSet, activeAudioSources, ctx } = input;
    let cutAny = false;
    for (let index = activeAudioSources.length - 1; index >= 0; index--) {
        const source = activeAudioSources[index] as ScheduledPartSource;
        const tag = source.scheduledPart;
        if (!tag || tag.trackId !== trackId) {
            continue;
        }
        const replacement = parts.find(
            (part) =>
                part.id === tag.clipId &&
                part.audioBufferId !== undefined &&
                audioPartKey(part, part.audioBufferId) === tag.partKey
        );
        let replacementBuffer: AudioBuffer | null = null;
        if (replacement?.audioBufferId) {
            replacementBuffer = getCachedAudioBuffer({ bufferId: replacement.audioBufferId });
        }
        const replacedBuffer = replacementBuffer !== null && replacementBuffer !== source.buffer;
        const changedCompensation = source.compensationSeconds !== getCompensationDelay(trackId);
        if (resolvesSamePart(parts, tag) && !replacedBuffer && !changedCompensation) {
            continue;
        }
        if (source.scheduledStartTime !== undefined && source.scheduledStartTime >= ctx.currentTime) {
            source.stop(ctx.currentTime);
            source.scheduledStopTime = ctx.currentTime;
        } else {
            cutSource(source, ctx);
            source.scheduledStopTime = ctx.currentTime + 0.005;
        }
        activeAudioSources.splice(index, 1);
        scheduledAudioClipsSet.delete(tag.scheduledKey);
        cutAny = true;
    }
    return cutAny;
}

type ScheduledPartSpan = { startBeat: number; endBeat: number };

type ScheduledPartMeta = ScheduledPartSpan & {
    trackId: string;
    clipId: string;
    partKey: string;
    bufferId: string;
    buffer: AudioBuffer;
    compensation: number;
    regionStartBeat: number;
    regionEndBeat: number;
    programme: ReturnType<typeof partProgramme>;
};

type ScheduledPartRecord = ScheduledPartMeta & { scheduledKeys: Set<string> };

const scheduledPartMetadataBySet = new WeakMap<Set<string>, Map<string, ScheduledPartRecord>>();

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

function overlapsOrAbutsRecord(part: ScheduledPartSpan, record: ScheduledPartSpan): boolean {
    return part.startBeat <= record.endBeat && part.endBeat > record.startBeat;
}
type CandidatePart = { trackId: string; part: ResolvedAudioPart };
type SchedulableAudioTrack = { track: { id: string }; parts: readonly ResolvedAudioPart[] };

function indexCandidatePartsByClipId(
    audioTracks: readonly SchedulableAudioTrack[],
    metadata: ReadonlyMap<string, ScheduledPartRecord>
): Map<string, CandidatePart[]> {
    const clipIds = new Set<string>();
    for (const record of metadata.values()) {
        clipIds.add(record.clipId);
    }
    const candidatesByClipId = new Map<string, CandidatePart[]>();
    for (const { track, parts } of audioTracks) {
        for (const part of parts) {
            if (!clipIds.has(part.id)) {
                continue;
            }
            let candidates = candidatesByClipId.get(part.id);
            if (!candidates) {
                candidates = [];
                candidatesByClipId.set(part.id, candidates);
            }
            candidates.push({ trackId: track.id, part });
        }
    }
    return candidatesByClipId;
}

type CurrentPartEnvelope = {
    enabled: boolean;
    points: readonly { beatOffset: number; gainDb: number }[];
};

type RecordValidationContext = {
    compensationByTrack: Map<string, number>;
    envelopes: Record<string, CurrentPartEnvelope> | undefined;
    buffersByBufferId: Map<string, AudioBuffer | null>;
    fromBeat: number;
    toBeat: number;
};

function samePartEnvelope(
    recorded: ReturnType<typeof partProgramme>['envelope'],
    current: CurrentPartEnvelope | undefined
): boolean {
    if (recorded === null) {
        return current === undefined;
    }
    if (!current || recorded.enabled !== current.enabled || recorded.points.length !== current.points.length) {
        return false;
    }
    for (const [index, [beatOffset, gainDb]] of recorded.points.entries()) {
        const point = current.points[index];
        if (point === undefined || beatOffset !== point.beatOffset || gainDb !== point.gainDb) {
            return false;
        }
    }
    return true;
}

/** Compare the snapshot captured at emission, without rebuilding the serialized key or rereading envelopes per record. */
function samePartProgramme(
    recorded: ReturnType<typeof partProgramme>,
    part: ResolvedAudioPart,
    currentEnvelope: CurrentPartEnvelope | undefined
): boolean {
    return (
        valuesEqual(recorded.source, partProgrammeSource(part)) && samePartEnvelope(recorded.envelope, currentEnvelope)
    );
}

function recordValidationContext(
    compensationByTrack: Map<string, number>,
    fromBeat: number,
    toBeat: number
): RecordValidationContext {
    return {
        compensationByTrack,
        envelopes: gainEnvelopeStore.value?.envelopes,
        buffersByBufferId: new Map(),
        fromBeat,
        toBeat,
    };
}

/** Buffer identity only needs a fresh look while the recorded span can still take part in this pass. */
function recordTouchesWindow(record: ScheduledPartRecord, validation: RecordValidationContext): boolean {
    return record.startBeat <= validation.toBeat && record.endBeat >= validation.fromBeat;
}

function bufferForPass(bufferId: string, buffersByBufferId: Map<string, AudioBuffer | null>): AudioBuffer | null {
    const cached = buffersByBufferId.get(bufferId);
    if (cached !== undefined) {
        return cached;
    }
    const buffer = getCachedAudioBuffer({ bufferId });
    buffersByBufferId.set(bufferId, buffer);
    return buffer;
}

function recordStillScheduled(
    record: ScheduledPartRecord,
    candidates: readonly CandidatePart[],
    validation: RecordValidationContext
): boolean {
    if (compensationAt(validation.compensationByTrack, record.trackId) !== record.compensation) {
        return false;
    }
    const envelope = validation.envelopes?.[record.clipId];
    return candidates.some(({ trackId, part }) => {
        if (trackId !== record.trackId) {
            return false;
        }
        const bufferId = playableAudioBufferId(part);
        if (bufferId === null || bufferId !== record.bufferId) {
            return false;
        }
        if (part.regionStartBeat !== record.regionStartBeat || part.regionEndBeat !== record.regionEndBeat) {
            return false;
        }
        if (!samePartProgramme(record.programme, part, envelope)) {
            return false;
        }
        if (!recordTouchesWindow(record, validation)) {
            return true;
        }
        return bufferForPass(bufferId, validation.buffersByBufferId) === record.buffer;
    });
}

function isPlayablePart(part: ResolvedAudioPart): boolean {
    const bufferId = playableAudioBufferId(part);
    return bufferId !== null && getCachedAudioBuffer({ bufferId }) !== null;
}

function recordHasPlayableReplacement(
    record: ScheduledPartRecord,
    audioTracks: readonly SchedulableAudioTrack[],
    candidatesByClipId: ReadonlyMap<string, readonly CandidatePart[]>
): boolean {
    const sameClipCandidates = candidatesByClipId.get(record.clipId) ?? [];
    if (sameClipCandidates.some(({ part }) => isPlayablePart(part))) {
        return true;
    }
    for (const { track, parts } of audioTracks) {
        for (const part of parts) {
            if (part.id === record.clipId) {
                continue;
            }
            if (track.id === record.trackId) {
                if (!overlapsOrAbutsRecord(part, record)) {
                    continue;
                }
            } else if (part.startBeat > record.startBeat || part.endBeat < record.endBeat) {
                continue;
            }
            if (isPlayablePart(part)) {
                return true;
            }
        }
    }
    return false;
}

/** A frozen-media handoff already booked the retiring source its future compensated stop. */
function hasFutureMediaOwnerStop(
    activeAudioSources: readonly AudioBufferSourceNode[],
    trackId: string,
    now: number
): boolean {
    return activeAudioSources.some((candidate) => {
        const source = candidate as ScheduledPartSource;
        return (
            source.scheduledTrackId === trackId &&
            source.scheduledStopTime !== undefined &&
            source.scheduledStopTime > now &&
            source.scheduledMediaOwnerStopTime === source.scheduledStopTime
        );
    });
}

function cutAbsentTrackSources(
    trackId: string,
    activeAudioSources: AudioBufferSourceNode[],
    scheduledAudioClipsSet: Set<string>,
    ctx: BaseAudioContext
): boolean {
    if (hasFutureMediaOwnerStop(activeAudioSources, trackId, ctx.currentTime)) {
        return false;
    }
    return cutSupersededParts({
        trackId,
        parts: [],
        scheduledAudioClipsSet,
        activeAudioSources,
        ctx,
    });
}

/**
 * Retire dedup keys recorded for an earlier or faster source that already
 * ended (`onended` emptied `activeAudioSources`) once the track's current
 * resolution no longer holds the recorded programme snapshot, or within this
 * window the same cached AudioBuffer. One record spans every scheduled key a
 * part's loop iterations hold. A full
 * pass also retires records whose track is no longer scheduled (muted, frozen
 * or deleted), cutting any source that still owns their keys first; an
 * onlyTrackId pass leaves those records alone. A source already handed off to
 * frozen media keeps its future media-owner stop instead of receiving another
 * cut; otherwise sources still owning the keys are cut first. Returns whether
 * it cut a source and whether a replacement playable part reopens the playhead
 * window.
 * Compensation is read once per track per pass and compared with the amount
 * recorded when the keys were emitted.
 */
type RetireSupersededKeysInput = {
    audioTracks: readonly { track: { id: string }; parts: readonly ResolvedAudioPart[] }[];
    scheduledAudioClipsSet: Set<string>;
    retireAbsentTracks: boolean;
    compensationByTrack: Map<string, number>;
    activeAudioSources: AudioBufferSourceNode[];
    ctx: BaseAudioContext;
    accumulatedPosition: number;
    fromBeat: number;
    toBeat: number;
};

function retirementMetadataFor(scheduledAudioClipsSet: Set<string>): Map<string, ScheduledPartRecord> | null {
    const metadata = scheduledPartMetadataBySet.get(scheduledAudioClipsSet);
    if (!metadata || metadata.size === 0) {
        return null;
    }
    if (scheduledAudioClipsSet.size === 0) {
        scheduledPartMetadataBySet.delete(scheduledAudioClipsSet);
        return null;
    }
    return metadata;
}

function retireSupersededKeys(input: RetireSupersededKeysInput): {
    cutAny: boolean;
    supersededPlayable: boolean;
} {
    const {
        audioTracks,
        scheduledAudioClipsSet,
        retireAbsentTracks,
        compensationByTrack,
        activeAudioSources,
        ctx,
        accumulatedPosition,
        fromBeat,
        toBeat,
    } = input;
    const metadata = retirementMetadataFor(scheduledAudioClipsSet);
    if (!metadata) {
        return { cutAny: false, supersededPlayable: false };
    }
    const audioTrackIds = new Set(audioTracks.map(({ track }) => track.id));
    const candidatesByClipId = indexCandidatePartsByClipId(audioTracks, metadata);
    const validation = recordValidationContext(compensationByTrack, Math.min(accumulatedPosition, fromBeat), toBeat);
    let cutAny = false;
    let supersededPlayable = false;
    for (const [partKey, record] of metadata) {
        const trackIsScheduled = audioTrackIds.has(record.trackId);
        const candidates = candidatesByClipId.get(record.clipId) ?? [];
        if (!trackIsScheduled) {
            if (!retireAbsentTracks) {
                continue;
            }
            cutAny = cutAbsentTrackSources(record.trackId, activeAudioSources, scheduledAudioClipsSet, ctx) || cutAny;
        } else if (recordStillScheduled(record, candidates, validation)) {
            continue;
        }
        forgetMissingScheduledKeys(record, scheduledAudioClipsSet);
        if (record.scheduledKeys.size === 0) {
            metadata.delete(partKey);
            continue;
        }
        for (const scheduledKey of record.scheduledKeys) {
            scheduledAudioClipsSet.delete(scheduledKey);
        }
        metadata.delete(partKey);
        if (recordHasPlayableReplacement(record, audioTracks, candidatesByClipId)) {
            supersededPlayable = true;
        }
    }
    return { cutAny, supersededPlayable };
}

export const scheduledAudioPartKeys = {
    playableAudioBufferId,
    partProgramme,
    audioPartKey,
    cutSupersededParts,
    recordScheduledPartKey,
    compensationAt,
    partKeyForPass,
    retireSupersededKeys,
};
