import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { projectAudioLoopPassSegments } from '#/utils/audioSourceTime';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { hasExactAudioSourceFields } from '#/utils/hasExactAudioSourceFields';

import { type StripSilenceActionSnapshot } from '../events/arrangementClipSnapshots';
import { type Clip } from '../models/Track';
import { type WarpState } from '../models/WarpMarker';
import { getTrackState, type TrackState } from '../repositories/track/getTrackState';
import { readClipSatelliteEntry, type ClipSatelliteEntry } from '../stores/clipSatelliteState';
import { type ClipGainEnvelope, type GainEnvelopePoint } from '../stores/gainEnvelopeStore';
import { resolveEligibleClipWriteTarget } from '../stores/resolveEligibleClipWriteTarget';

import { keyMigratedAutomationLanes } from './clip/keyMigratedAutomationLanes';
import { readClipScopedAutomationLanes, type AutomationLaneValue } from './clip/readClipScopedAutomationLanes';
import { consumedStretchFactor } from './clipEditing/consumedStretchFactor';
import { cutEdgeFadeEntry } from './clipEditing/cutEdgeFadeEntry';
import { getClipIdCensus } from './clipEditing/getClipIdCensus';
import { prepareAudioClipCutFields } from './clipEditing/prepareAudioClipCutFields';
import { stripCutEdgeMicroFades } from './clipEditing/stripCutEdgeMicroFades';
import { liveTempoTimeline } from './liveTempoTimeline';

type PrepareStripSilenceInput = {
    clipId: string;
    threshold?: number;
    minDuration?: number;
    /** The segments' clip ids a compiled strip recorded, in timeline order; drawn fresh when absent. */
    segmentClipIds?: readonly string[];
    /** The migrated lanes' ids a compiled strip recorded, in creation order; drawn fresh when absent. */
    automationLaneIds?: readonly string[];
};

type Region = { startSample: number; endSample: number };
type TimelineRegion = { startBeat: number; endBeat: number; sourceStartSeconds: number };

/** Derived rather than imported: Automation owns the point model. */
type AutomationLanePoint = AutomationLaneValue['points'][number];

/** One continuous source pass; loop resets start a separate window. */
type PlayedWindow = {
    startSample: number;
    endSample: number;
    startBeat: number;
    endBeat: number;
    sourceStartSeconds: number;
    sourceEndSeconds: number;
};

function emptySatelliteEntry(clipId: string): ClipSatelliteEntry {
    return { clipId, gainEnvelope: null, warpState: null };
}

/** Read the same signed source intervals and repeat grid as playback. */
function resolvePlayedWindows(clip: Clip, buffer: AudioBuffer, bufferLength: number): PlayedWindow[] {
    if (!hasExactAudioSourceFields(clip) || !Number.isFinite(buffer.sampleRate) || buffer.sampleRate <= 0) {
        return [];
    }
    const loop = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const stretchRatio = consumedStretchFactor(clip);
    const windows: PlayedWindow[] = [];
    for (const part of projectAudioLoopPassSegments({
        clip,
        loopLengthBeats: loop.loopLengthBeats,
        iterationStartBeat: clip.startBeat,
        iterationEndBeat: clip.endBeat,
        stretchRatio,
        tempoAtClipStart: liveTempoTimeline.tempoAtBeat(clip.startBeat),
        secondsAtBeat: liveTempoTimeline.secondsAtBeat,
    })) {
        const startBeat = clip.startBeat + part.startOffsetBeats;
        const endBeat = clip.startBeat + part.endOffsetBeats;
        const sourceEndSeconds =
            part.sourceStartSeconds +
            stretchRatio * (liveTempoTimeline.secondsAtBeat(endBeat) - liveTempoTimeline.secondsAtBeat(startBeat));
        // Sample n represents [n/rate, (n+1)/rate). Include partial edge samples,
        // then clamp their detected regions to the actual signed pass below.
        const startSample = Math.max(0, Math.floor(part.sourceStartSeconds * buffer.sampleRate));
        const endSample = Math.min(bufferLength, Math.ceil(sourceEndSeconds * buffer.sampleRate));
        if (endSample > startSample) {
            windows.push({
                startSample,
                endSample,
                startBeat,
                endBeat,
                sourceStartSeconds: part.sourceStartSeconds,
                sourceEndSeconds,
            });
        }
    }
    return windows;
}

function timelineRegion(
    region: Region,
    window: PlayedWindow,
    sampleRate: number,
    stretchRatio: number
): TimelineRegion {
    const passStartSeconds = liveTempoTimeline.secondsAtBeat(window.startBeat);
    const tempo = liveTempoTimeline.tempoAtBeat(window.startBeat);
    // The direct inverse preserves exact legacy positions only when the whole
    // governing map is flat. Equal endpoint tempos and total duration cannot
    // establish that: faster and slower interior spans can cancel each other.
    const flat = (tempoMapStore.value?.changes ?? []).every((change) => change.tempo === tempo);
    const beatAtSource = (seconds: number) => {
        const elapsed = (seconds - window.sourceStartSeconds) / stretchRatio;
        if (flat) {
            return window.startBeat + (elapsed * tempo) / 60;
        }
        return liveTempoTimeline.beatAtSeconds(passStartSeconds + elapsed);
    };
    const sourceStartSeconds = Math.max(window.sourceStartSeconds, region.startSample / sampleRate);
    return {
        startBeat: Math.max(window.startBeat, beatAtSource(sourceStartSeconds)),
        endBeat: Math.min(
            window.endBeat,
            beatAtSource(Math.min(window.sourceEndSeconds, region.endSample / sampleRate))
        ),
        sourceStartSeconds,
    };
}

/**
 * Every new segment inherits a copy of the target's gain envelope, re-keyed
 * to the segment and shifted so a point that lined up with a given moment of
 * audio still lines up with that same moment once the segment's own start
 * becomes beat 0 — `beatOffset` is clip-relative (see `gainEnvelopeStore`).
 * Not filtered to the segment's own span: envelope points outside a
 * segment's range are simply inert there, which keeps the split
 * non-destructive rather than silently dropping authored curve data.
 */
function rebaseGainEnvelope(
    envelope: ClipGainEnvelope | null,
    targetClipId: string,
    shift: number
): ClipGainEnvelope | null {
    if (!envelope) {
        return null;
    }
    const points: GainEnvelopePoint[] = envelope.points.map((point) => ({
        ...point,
        beatOffset: point.beatOffset - shift,
    }));
    return { clipId: targetClipId, enabled: envelope.enabled, points };
}

/**
 * Warp markers live in source-content beats: `detectTransientsForClip` writes
 * `beat` from the decoded buffer with no clip `audioOffsetBeats`. Each
 * segment therefore keeps the same marker set, unshifted — split also leaves
 * `originalBeat` / `warpedBeat` alone after partitioning by content beat.
 * Subtracting the segment's timeline start would treat them as clip-relative
 * and park them off their transients.
 */
function copyWarpState(warpState: WarpState | null): WarpState | null {
    if (!warpState) {
        return null;
    }
    return {
        ...warpState,
        markers: warpState.markers.map((marker) => ({ ...marker })),
    };
}

function pointsInsideSegment(points: readonly AutomationLanePoint[] | undefined, segment: Clip): AutomationLanePoint[] {
    return (points ?? [])
        .filter((point) => point.beat >= segment.startBeat && point.beat <= segment.endBeat)
        .map((point) => ({ ...point }));
}

/**
 * Clip-scoped automation lanes live in the ABSOLUTE timeline frame: their
 * points carry timeline beats, and `applyAutomation` evaluates them at the
 * playhead's absolute beat while gating on the owning clip's
 * `[startBeat, endBeat]` window. So a lane survives a split by being re-keyed,
 * points untouched, to the segment whose window still covers them — never by
 * rebasing the points, which would move the curve off the audio it was drawn
 * against.
 *
 * One source lane can therefore yield one copy per segment it reaches, which
 * is the split-automation convention (Logic splits region automation with the
 * region; REAPER take envelopes travel with each split item). Content that
 * lands only in the stripped silence has no surviving clip to belong to and
 * retires with that audio; a lane with no positional content at all keeps its
 * parameter alive on the first segment.
 */
function migrateAutomationLanesToSegments(
    lanes: readonly AutomationLaneValue[],
    segments: readonly Clip[]
): AutomationLaneValue[] {
    const migrated: AutomationLaneValue[] = [];
    for (const lane of lanes) {
        const claimedObjectIds = new Set<string>();
        let placed = false;
        for (const segment of segments) {
            const points = pointsInsideSegment(lane.points, segment);
            const trimPoints =
                lane.trimPoints === undefined ? undefined : pointsInsideSegment(lane.trimPoints, segment);
            const ghostPoints =
                lane.ghostPoints === undefined ? undefined : pointsInsideSegment(lane.ghostPoints, segment);
            // An object is a bounded container in the same absolute frame. It
            // goes to the first segment its span reaches so its id stays
            // unique across the split.
            const objects = lane.objects
                .filter(
                    (object) =>
                        !claimedObjectIds.has(object.id) &&
                        object.endBeat >= segment.startBeat &&
                        object.startBeat <= segment.endBeat
                )
                .map((object) => ({ ...object }));
            if (
                points.length === 0 &&
                (trimPoints?.length ?? 0) === 0 &&
                (ghostPoints?.length ?? 0) === 0 &&
                objects.length === 0
            ) {
                continue;
            }
            const laneId = `auto-${crypto.randomUUID()}`;
            for (const object of objects) {
                claimedObjectIds.add(object.id);
                object.laneId = laneId;
            }
            const segmentLane: AutomationLaneValue = { ...lane, id: laneId, clipId: segment.id, points, objects };
            if (trimPoints !== undefined) {
                segmentLane.trimPoints = trimPoints;
            }
            if (ghostPoints !== undefined) {
                segmentLane.ghostPoints = ghostPoints;
            }
            migrated.push(segmentLane);
            placed = true;
        }
        const hasPositionalContent =
            lane.points.length > 0 ||
            (lane.trimPoints?.length ?? 0) > 0 ||
            (lane.ghostPoints?.length ?? 0) > 0 ||
            lane.objects.length > 0;
        if (!placed && !hasPositionalContent) {
            migrated.push({ ...lane, id: `auto-${crypto.randomUUID()}`, clipId: segments[0]!.id });
        }
    }
    return migrated;
}

function detectSoundRegions(
    channels: readonly Float32Array[],
    threshold: number,
    sampleRate: number,
    window: PlayedWindow
): Region[] {
    const windowSize = Math.max(1, Math.floor(sampleRate * 0.01));
    const regions: Region[] = [];
    let inSound = false;
    let regionStart = window.startSample;

    for (let index = window.startSample; index < window.endSample; index += windowSize) {
        let peak = 0;
        const end = Math.min(index + windowSize, window.endSample);
        for (const channelData of channels) {
            for (let jIndex = index; jIndex < end; jIndex++) {
                const abs = Math.abs(channelData[jIndex]!);
                if (abs > peak) {
                    peak = abs;
                }
            }
        }

        if (peak > threshold) {
            if (!inSound) {
                regionStart = index;
                inSound = true;
            }
        } else if (inSound) {
            regions.push({ startSample: regionStart, endSample: index });
            inSound = false;
        }
    }
    if (inSound) {
        regions.push({ startSample: regionStart, endSample: window.endSample });
    }
    return regions;
}

function mergeCloseRegions(regions: readonly TimelineRegion[], minSilenceBeats: number): TimelineRegion[] {
    const merged: TimelineRegion[] = [];
    for (const region of regions) {
        const last = merged[merged.length - 1];
        if (last) {
            const gapBeats = region.startBeat - last.endBeat;
            if (gapBeats <= 0 || gapBeats < minSilenceBeats) {
                last.endBeat = region.endBeat;
                continue;
            }
        }
        merged.push({ ...region });
    }
    return merged;
}

/**
 * One clip id per segment: drawn fresh, or the ones a compiled strip recorded, which must match
 * the segment count, be distinct, and name no clip the project already places anywhere.
 */
function resolveSegmentClipIds(
    segmentCount: number,
    segmentClipIds: readonly string[] | undefined,
    state: TrackState
): readonly string[] | null {
    if (segmentClipIds === undefined) {
        return Array.from({ length: segmentCount }, () => `clip-strip-${crypto.randomUUID()}`);
    }
    if (segmentClipIds.length !== segmentCount || new Set(segmentClipIds).size !== segmentClipIds.length) {
        return null;
    }
    const census = getClipIdCensus({ clipIds: segmentClipIds, state });
    if (segmentClipIds.some((segmentClipId) => segmentClipId.length === 0 || census.get(segmentClipId)!.length > 0)) {
        return null;
    }
    return segmentClipIds;
}

/**
 * Compute the before/after snapshot for splitting one audio clip into
 * silence-trimmed segments, including the satellite transition (ledger
 * #2108): the target's gain envelope and warp state are copied and rebased
 * onto every new segment; the target's clip-scoped automation lanes are
 * re-keyed, points verbatim, onto the segments whose windows still cover
 * them; the target id's own satellites never survive the split.
 */
export function prepareStripSilence({
    clipId,
    threshold = -40,
    minDuration = 0.5,
    segmentClipIds,
    automationLaneIds,
}: PrepareStripSilenceInput): {
    previous: StripSilenceActionSnapshot;
    next: StripSilenceActionSnapshot;
    newClipIds: readonly string[];
} | null {
    const target = resolveEligibleClipWriteTarget({ clipId });
    if (target.status !== 'eligible' || !('clipId' in target)) {
        return null;
    }

    const state = getTrackState();
    if (!state) {
        return null;
    }

    const track = state.tracks.find((candidate) => candidate.id === target.trackId);
    const targetClip: Clip | undefined = track?.clips.find((candidate) => candidate.id === target.clipId);
    if (!track || !targetClip || targetClip.type !== 'audio' || !targetClip.audioBufferId) {
        return null;
    }

    const buffer = getCachedAudioBuffer({ bufferId: targetClip.audioBufferId });
    if (!buffer) {
        return null;
    }

    const thresholdLinear = 10 ** (threshold / 20);
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel));
    const playedWindows = resolvePlayedWindows(targetClip, buffer, buffer.length);
    const stretchRatio = consumedStretchFactor(targetClip);
    const regions = playedWindows
        .flatMap((window) =>
            detectSoundRegions(channels, thresholdLinear, buffer.sampleRate, window).map((region) =>
                timelineRegion(region, window, buffer.sampleRate, stretchRatio)
            )
        )
        .filter((region) => region.endBeat > region.startBeat);
    if (regions.length <= 1) {
        return null;
    }

    const mergedRegions = mergeCloseRegions(regions, minDuration);
    if (mergedRegions.length <= 1) {
        return null;
    }

    const resolvedSegmentClipIds = resolveSegmentClipIds(mergedRegions.length, segmentClipIds, state);
    if (!resolvedSegmentClipIds) {
        return null;
    }

    const targetSatelliteEntry = readClipSatelliteEntry(targetClip.id);
    const targetAutomationLanes = readClipScopedAutomationLanes([targetClip.id]);

    const newClips: Clip[] = [];
    const newClipSatellites: ClipSatelliteEntry[] = [];
    for (const [index, region] of mergedRegions.entries()) {
        const newClipId = resolvedSegmentClipIds[index]!;
        const { startBeat, endBeat } = region;
        const source = prepareAudioClipCutFields(targetClip, startBeat, 0);
        if (!source || source.audioOffsetSeconds === undefined) {
            return null;
        }
        const shift = startBeat - targetClip.startBeat;
        const cut = {
            start: startBeat > targetClip.startBeat + CLIP_LOOP_WINDOW_BEAT_TOLERANCE,
            end: endBeat < targetClip.endBeat - CLIP_LOOP_WINDOW_BEAT_TOLERANCE,
        };
        newClips.push(
            stripCutEdgeMicroFades(
                {
                    ...targetClip,
                    id: newClipId,
                    startBeat,
                    endBeat,
                    ...cutEdgeFadeEntry(cut),
                    // Compatibility only; canonical seconds and the original pass anchors govern playback.
                    audioOffsetBeats:
                        (region.sourceStartSeconds * liveTempoTimeline.tempoAtBeat(targetClip.startBeat)) / 60,
                    ...source,
                    // Detection owns this exact source boundary. Round-tripping it
                    // through song beats can move the waveform head one sample early.
                    audioOffsetSeconds: region.sourceStartSeconds,
                },
                cut
            )
        );
        newClipSatellites.push({
            clipId: newClipId,
            gainEnvelope: rebaseGainEnvelope(targetSatelliteEntry.gainEnvelope, newClipId, shift),
            warpState: copyWarpState(targetSatelliteEntry.warpState),
        });
    }

    const migratedAutomationLanes = keyMigratedAutomationLanes(
        migrateAutomationLanesToSegments(targetAutomationLanes, newClips),
        automationLaneIds
    );
    if (!migratedAutomationLanes) {
        return null;
    }

    const previousClipSatellites: ClipSatelliteEntry[] = [
        targetSatelliteEntry,
        ...newClips.map((clip) => emptySatelliteEntry(clip.id)),
    ];
    const nextClipSatellites: ClipSatelliteEntry[] = [emptySatelliteEntry(targetClip.id), ...newClipSatellites];

    const clipsInTrackOrder = track.clips.filter((clip) => clip.id === targetClip.id);
    const newClipIds = newClips.map((clip) => clip.id);

    const previous: StripSilenceActionSnapshot = {
        trackId: track.id,
        clips: structuredClone(clipsInTrackOrder),
        clipOrder: track.clips.map((clip) => clip.id),
        clipSatellites: previousClipSatellites,
        clipAutomationLanes: targetAutomationLanes,
    };
    const next: StripSilenceActionSnapshot = {
        trackId: track.id,
        clips: structuredClone(newClips),
        clipOrder: track.clips.flatMap((clip) => (clip.id === targetClip.id ? newClipIds : [clip.id])),
        clipSatellites: nextClipSatellites,
        clipAutomationLanes: migratedAutomationLanes,
    };

    return { previous, next, newClipIds };
}
