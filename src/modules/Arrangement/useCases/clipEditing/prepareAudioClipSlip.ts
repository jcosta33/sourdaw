import { type AudioSourceTile, captureAudioSourceState, type AudioSourceSnapshot } from '#/utils/audioSourceTime';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type ResolvedClip } from '../../models/ResolvedClip';
import { type CompRegion, type TakeLane } from '../../models/TakeLane';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { decodeExactTakeLaneSnapshots } from '../../stores/takeLaneStore';
import { captureResolvedAudioSourceSnapshot } from '../comping/captureResolvedAudioSourceSnapshot';
import { resolveCompingProgramme } from '../comping/resolveCompingProgramme';
import { resolveEffectiveCompRegions } from '../comping/resolveEffectiveCompRegions';

export type AudioClipSlipSnapshot = { clip: Clip; lanes: TakeLane[] };

function shiftedSnapshot(source: AudioSourceSnapshot, seconds: number): AudioSourceSnapshot {
    return {
        ...source,
        audioOffsetSeconds: source.audioOffsetSeconds + seconds,
        audioLoopStartSeconds: source.audioLoopStartSeconds + seconds,
        audioLoopPassEntrySeconds: source.audioLoopPassEntrySeconds + seconds,
    };
}

function projectSlipTakes(lane: TakeLane, clip: Clip, tempo: number, seconds: number) {
    const takes = [];
    for (const take of lane.takes) {
        if (take.clipId !== clip.id || take.passAnchorSeconds === undefined) {
            takes.push(take);
            continue;
        }
        const hasBeat = Object.hasOwn(take, 'passOriginBeat');
        const hasSource = Object.hasOwn(take, 'passOriginSourceSeconds');
        if (
            hasBeat !== hasSource ||
            (hasBeat && (!Number.isFinite(take.passOriginBeat) || !Number.isFinite(take.passOriginSourceSeconds)))
        ) {
            return null;
        }
        // A legacy placed pass currently reads the beat offset, even when
        // the raw clip has newer source fields. Capture that actual basis.
        const origin = take.passOriginSourceSeconds ?? ((clip.audioOffsetBeats ?? 0) * 60) / tempo;
        const shifted = origin + seconds;
        if (!Number.isFinite(shifted)) {
            return null;
        }
        takes.push({
            ...take,
            passOriginBeat: take.passOriginBeat ?? clip.startBeat,
            passOriginSourceSeconds: shifted,
        });
    }
    return takes;
}

function shouldPromoteSlipGap(input: {
    lane: TakeLane;
    effectiveRegions: readonly CompRegion[];
    clipId: string;
    fragment: ResolvedClip;
    gaps: readonly AudioSourceTile[];
}): boolean {
    if (input.effectiveRegions.length === 0 && !input.lane.baseGapAudioSources?.length) {
        return false;
    }
    const coveredByRegion = input.effectiveRegions.some(
        (region) => region.startBeat < input.fragment.endBeat && region.endBeat > input.fragment.startBeat
    );
    if (coveredByRegion) {
        return false;
    }
    return !input.gaps.some(
        (tile) =>
            tile.clipId === input.clipId &&
            tile.startBeat <= input.fragment.startBeat &&
            tile.endBeat >= input.fragment.endBeat
    );
}

function projectSlipLane(
    lane: TakeLane,
    clip: Clip,
    tempo: number,
    seconds: number,
    timeline: TempoTimeline
): TakeLane | null {
    const programme = resolveCompingProgramme(clip.trackId, [clip], { lanes: [lane] }, timeline);
    const takes = projectSlipTakes(lane, clip, tempo, seconds);
    if (!takes) {
        return null;
    }
    const effectiveRegions = resolveEffectiveCompRegions(lane, [clip]);
    const targetTakes = new Set(lane.takes.filter((take) => take.clipId === clip.id).map((take) => take.id));
    const regions = [];
    for (const region of lane.activeCompRegions) {
        const take = lane.takes.find((row) => row.id === region.takeId);
        if (!targetTakes.has(region.takeId) || take?.passAnchorSeconds !== undefined) {
            regions.push(region);
            continue;
        }
        const fragment = programme.find(
            (part) => part.id === clip.id && part.startBeat >= region.startBeat && part.endBeat <= region.endBeat
        );
        const snapshot = region.audioSource ?? (fragment && captureResolvedAudioSourceSnapshot(fragment, timeline));
        if (!snapshot) {
            // An entirely hidden selection owns no audible source to promote.
            regions.push(region);
            continue;
        }
        regions.push({ ...region, audioSource: shiftedSnapshot(snapshot, seconds) });
    }
    const gaps = (lane.baseGapAudioSources ?? []).map((tile) =>
        tile.clipId === clip.id ? { ...tile, audioSource: shiftedSnapshot(tile.audioSource, seconds) } : tile
    );
    for (const fragment of programme) {
        if (!shouldPromoteSlipGap({ lane, effectiveRegions, clipId: clip.id, fragment, gaps })) {
            continue;
        }
        const snapshot = captureResolvedAudioSourceSnapshot(fragment, timeline);
        if (!snapshot) {
            return null;
        }
        gaps.push({
            clipId: clip.id,
            startBeat: fragment.startBeat,
            endBeat: fragment.endBeat,
            audioSource: shiftedSnapshot(snapshot, seconds),
        });
    }
    const next: TakeLane = { ...lane, takes, activeCompRegions: regions };
    if (gaps.length > 0 || Object.hasOwn(lane, 'baseGapAudioSources')) {
        next.baseGapAudioSources = gaps.sort((a, b) => a.clipId.localeCompare(b.clipId) || a.startBeat - b.startBeat);
    }
    return next;
}

function clearMicroFadeFlagsOnSlip(afterClip: Clip, seconds: number): void {
    if (seconds === 0) {
        return;
    }
    if (Object.hasOwn(afterClip, 'skipMicroFadeIn')) {
        delete afterClip.skipMicroFadeIn;
    }
    if (Object.hasOwn(afterClip, 'skipMicroFadeOut')) {
        delete afterClip.skipMicroFadeOut;
    }
}

/** Translate media coordinates, retaining the independent first head and repeat grid. */
export function prepareAudioClipSlip(
    before: AudioClipSlipSnapshot,
    offsetBeats: number,
    timeline: TempoTimeline
): AudioClipSlipSnapshot | null {
    const clip = before.clip;
    const tempo = timeline.tempoAtBeat(clip.startBeat);
    if (
        clip.type !== 'audio' ||
        clip.locked ||
        !Number.isFinite(offsetBeats) ||
        !Number.isFinite(tempo) ||
        tempo <= 0 ||
        !hasExactAudioSourceFields(clip) ||
        before.lanes.length > 1 ||
        before.lanes.some((lane) => lane.trackId !== clip.trackId)
    ) {
        return null;
    }
    const loop = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const source = captureAudioSourceState(clip, loop.loopLengthBeats, tempo);
    if (!source) {
        return null;
    }
    const seconds = (offsetBeats * 60) / tempo - source.audioUnwrappedOffsetSeconds;
    const afterClip: Clip = {
        ...clip,
        ...source,
        audioOffsetBeats: offsetBeats,
        audioOffsetSeconds: source.audioOffsetSeconds + seconds,
        audioUnwrappedOffsetSeconds: source.audioUnwrappedOffsetSeconds + seconds,
    };
    if (source.audioLoopStartSeconds !== undefined) {
        afterClip.audioLoopStartSeconds = source.audioLoopStartSeconds + seconds;
    }
    if (source.audioLoopPassEntrySeconds !== undefined) {
        afterClip.audioLoopPassEntrySeconds = source.audioLoopPassEntrySeconds + seconds;
    }
    clearMicroFadeFlagsOnSlip(afterClip, seconds);
    if (!Number.isFinite(seconds) || !hasExactAudioSourceFields(afterClip)) {
        return null;
    }
    const lanes: TakeLane[] = [];
    for (const lane of before.lanes) {
        const next = projectSlipLane(lane, clip, tempo, seconds, timeline);
        if (!next) {
            return null;
        }
        lanes.push(next);
    }
    return decodeExactTakeLaneSnapshots(lanes) ? { clip: afterClip, lanes } : null;
}
