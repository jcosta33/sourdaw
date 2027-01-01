import { gainEnvelopeStore } from '#/modules/Arrangement/stores';
import { getCachedAudioBuffer, getCompensationDelay } from '#/modules/AudioEngine/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type SourceWithFade } from '../../models/SourceWithFade';
import { cutSource } from '../playheadScheduler/cutSource';

import {
    scheduledAudioPartIdentity,
    type PartProgramme,
    type ResolvedAudioPart,
    type ScheduledPartSource,
} from './scheduledAudioPartIdentity';
import {
    scheduledPartMetadata,
    type CandidatePart,
    type ScheduledPartSpan,
    type ScheduledPartRecord,
    type SchedulableAudioTrack,
} from './scheduledPartMetadata';

const { audioPartKey, partProgrammeSource, playableAudioBufferId, resolvesSamePart } = scheduledAudioPartIdentity;
const {
    compensationAt,
    forgetMissingScheduledKeys,
    forgetScheduledAudioKey,
    openScheduledPartRetirement,
    rememberScheduledTrackReturn,
    retainOwnedScheduledKeys,
    scheduledPartSetSizeDiffers,
} = scheduledPartMetadata;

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

function cutScheduledPartSource(source: ScheduledPartSource, ctx: BaseAudioContext): void {
    if (source.scheduledStartTime !== undefined && source.scheduledStartTime >= ctx.currentTime) {
        source.stop(ctx.currentTime);
        source.scheduledStopTime = ctx.currentTime;
    } else {
        cutSource(source, ctx);
        source.scheduledStopTime = ctx.currentTime + 0.005;
    }
}

function cutSupersededParts(input: CutSupersededPartsInput): boolean {
    const { trackId, parts, scheduledAudioClipsSet, activeAudioSources, ctx } = input;
    let cutAny = false;
    for (let index = activeAudioSources.length - 1; index >= 0; index--) {
        const source = activeAudioSources[index] as ScheduledPartSource;
        const tag = source.scheduledPart;
        if (!tag || tag.trackId !== trackId) {
            continue;
        }
        if (hasFutureMediaOwnerStop(source, ctx.currentTime)) {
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
        cutScheduledPartSource(source, ctx);
        activeAudioSources.splice(index, 1);
        forgetScheduledKeyIfUnowned(scheduledAudioClipsSet, tag.scheduledKey, activeAudioSources);
        cutAny = true;
    }
    return cutAny;
}

function overlapsOrAbutsRecord(part: ScheduledPartSpan, record: ScheduledPartSpan): boolean {
    return part.startBeat <= record.endBeat && part.endBeat > record.startBeat;
}

function indexCandidatePartsByClipId(
    audioTracks: readonly SchedulableAudioTrack[],
    entries: Iterable<[string, ScheduledPartRecord]>
): Map<string, CandidatePart[]> {
    const clipIds = new Set<string>();
    for (const [, record] of entries) {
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

function samePartEnvelope(recorded: PartProgramme['envelope'], current: CurrentPartEnvelope | undefined): boolean {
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
    recorded: PartProgramme,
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

/** A frozen-media handoff already booked this retiring source its future compensated stop. */
function hasFutureMediaOwnerStop(source: ScheduledPartSource, now: number): boolean {
    return (
        source.scheduledStopTime !== undefined &&
        source.scheduledStopTime > now &&
        source.scheduledMediaOwnerStopTime === source.scheduledStopTime
    );
}

function cutAbsentTrackSources(
    trackId: string,
    activeAudioSources: AudioBufferSourceNode[],
    scheduledAudioClipsSet: Set<string>,
    ctx: BaseAudioContext
): boolean {
    return cutSupersededParts({
        trackId,
        parts: [],
        scheduledAudioClipsSet,
        activeAudioSources,
        ctx,
    });
}

function scheduledKeysOwnedBy(activeAudioSources: readonly AudioBufferSourceNode[]): Set<string> {
    const ownedScheduledKeys = new Set<string>();
    for (const candidate of activeAudioSources as SourceWithFade[]) {
        if (candidate.scheduledAudioKey !== undefined) {
            ownedScheduledKeys.add(candidate.scheduledAudioKey);
        }
    }
    return ownedScheduledKeys;
}

function forgetScheduledKeyIfUnowned(
    scheduledAudioClipsSet: Set<string>,
    scheduledKey: string,
    activeAudioSources: readonly AudioBufferSourceNode[]
): void {
    for (const candidate of activeAudioSources as SourceWithFade[]) {
        if (candidate.scheduledAudioKey === scheduledKey) {
            return;
        }
    }
    forgetScheduledAudioKey(scheduledAudioClipsSet, scheduledKey);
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

type PruneMissingRecordKeysInput = {
    record: ScheduledPartRecord;
    scheduledAudioClipsSet: Set<string>;
    pruneMissingKeys: boolean;
    trackIsScheduled: boolean;
    retireAbsentTracks: boolean;
};

function pruneMissingRecordKeys(input: PruneMissingRecordKeysInput): boolean {
    const { record, scheduledAudioClipsSet, pruneMissingKeys, trackIsScheduled, retireAbsentTracks } = input;
    if (!pruneMissingKeys) {
        return false;
    }
    if (!trackIsScheduled && retireAbsentTracks) {
        return false;
    }
    forgetMissingScheduledKeys(record, scheduledAudioClipsSet);
    return record.scheduledKeys.size === 0;
}

function rememberAndCutAbsentTrack(
    record: ScheduledPartRecord,
    scheduledAudioClipsSet: Set<string>,
    activeAudioSources: AudioBufferSourceNode[],
    ctx: BaseAudioContext
): boolean {
    rememberScheduledTrackReturn(scheduledAudioClipsSet, record.trackId);
    return cutAbsentTrackSources(record.trackId, activeAudioSources, scheduledAudioClipsSet, ctx);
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
    const retirement = openScheduledPartRetirement(scheduledAudioClipsSet);
    if (!retirement) {
        return { cutAny: false, supersededPlayable: false };
    }
    const audioTrackIds = new Set(audioTracks.map(({ track }) => track.id));
    const candidatesByClipId = indexCandidatePartsByClipId(audioTracks, retirement.entries());
    let ownedScheduledKeys = scheduledKeysOwnedBy(activeAudioSources);
    const validation = recordValidationContext(compensationByTrack, Math.min(accumulatedPosition, fromBeat), toBeat);
    const pruneMissingKeys = scheduledPartSetSizeDiffers(scheduledAudioClipsSet);
    let cutAny = false;
    let supersededPlayable = false;
    for (const [partKey, record] of retirement.entries()) {
        const trackIsScheduled = audioTrackIds.has(record.trackId);
        // An absent track still owes its return and the cut of any source that
        // owns its keys even when its recorded keys are already gone from the
        // Set; only an absent record this pass must not retire (an only-track
        // pass) may drop its stale keys before the absent branch.
        if (
            pruneMissingRecordKeys({
                record,
                scheduledAudioClipsSet,
                pruneMissingKeys,
                trackIsScheduled,
                retireAbsentTracks,
            })
        ) {
            retirement.deleteRecord(partKey);
            continue;
        }
        const candidates = candidatesByClipId.get(record.clipId) ?? [];
        if (!trackIsScheduled) {
            if (!retireAbsentTracks) {
                continue;
            }
            if (rememberAndCutAbsentTrack(record, scheduledAudioClipsSet, activeAudioSources, ctx)) {
                cutAny = true;
            }
            ownedScheduledKeys = scheduledKeysOwnedBy(activeAudioSources);
        } else if (recordStillScheduled(record, candidates, validation)) {
            continue;
        }
        forgetMissingScheduledKeys(record, scheduledAudioClipsSet);
        if (record.scheduledKeys.size === 0) {
            retirement.deleteRecord(partKey);
            continue;
        }
        if (retainOwnedScheduledKeys(record, scheduledAudioClipsSet, ownedScheduledKeys)) {
            continue;
        }
        retirement.deleteRecord(partKey);
        if (recordHasPlayableReplacement(record, audioTracks, candidatesByClipId)) {
            supersededPlayable = true;
        }
    }
    retirement.finish();
    return { cutAny, supersededPlayable };
}

export const scheduledPartRetirement = {
    cutSupersededParts,
    retireSupersededKeys,
};
