import { takeLaneStore, type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import { frozenMidiTakeOccurrenceOriginBeat, isFrozenMidiTakeSource } from '#/modules/MIDI/stores';
import {
    audioSourceSnapshotAtBeat,
    captureAudioSourceSnapshot,
    partitionAudioSourceTiles,
    audioTakeFragmentSource,
    resolveAudioTakeSource,
    hasCanonicalAudioTakeSource,
} from '#/utils/audioSourceTime';
import { resolveLoopAnchoredStartBeat } from '#/utils/clipLoopOrigin';
import { compBaseGapWindows } from '#/utils/compBaseGapWindows';
import { applyCompFragmentFades } from '#/utils/sliceClipFades';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { liveTempoTimeline, type ResolutionTempoTimeline } from '../livePlayback/liveTempoTimeline';

type Take = TakeLaneStoreState['lanes'][number]['takes'][number];
type TrackClip = Track['clips'][number];

export type ResolvedClip = Track['clips'][number] & {
    regionStartBeat: number;
    regionEndBeat: number;
    sourceStartBeat: number;
    midiTakeSource?: NonNullable<Take['midiSource']>;
    midiTakeId?: string;
    midiTakeRecordingPassIndex?: number;
};

type TakeMedia = {
    earliestBeat: number;
    latestBeatAt?: (fragmentStartBeat: number) => number;
    sourceStartBeat: number;
    offsetAt: (beat: number) => number;
    offsetSecondsAt?: (beat: number) => number;
};

/*
 * Everything below mirrors the Arrangement comping resolver and the helpers it
 * reads (`resolveTakeMedia`, `clipMediaOffsetAt`, `withMediaOffsetBeats`) so
 * both renderers read the same material for the same fragment. The law is kept
 * as a copy because the Arrangement use-case barrel pulls the whole Arrangement
 * graph, which cycles back through AudioEngine, into this pure resolver.
 */

/** A render places beats on whole samples, so a constant span may be off by up to a sample. */
const CONSTANT_TEMPO_TOLERANCE_SECONDS = 1e-4;

function isTempoConstantBetween(timeline: ResolutionTempoTimeline, fromBeat: number, toBeat: number): boolean {
    const tempo = timeline.tempoAtBeat(fromBeat);
    if (timeline.tempoAtBeat(toBeat) !== tempo) {
        return false;
    }
    const spanSeconds = timeline.secondsAtBeat(toBeat) - timeline.secondsAtBeat(fromBeat);
    return Math.abs(spanSeconds - ((toBeat - fromBeat) * 60) / tempo) <= CONSTANT_TEMPO_TOLERANCE_SECONDS;
}

function clipEntrySeconds(timeline: ResolutionTempoTimeline, startBeat: number, mediaOffsetBeats: number): number {
    return (mediaOffsetBeats * 60) / timeline.tempoAtBeat(startBeat);
}

function clipOwnMediaOffset(clip: TrackClip): number {
    return clip.type === 'audio' ? (clip.audioOffsetBeats ?? 0) : (clip.midiOffsetBeats ?? 0);
}

/**
 * The offset a fragment of `clip` starting at `beat` carries to enter the
 * clip's own media at what sounds there: beats added to the clip's own offset
 * for MIDI and across a span no tempo change lies in, and otherwise the clip's
 * media seconds at `beat` converted at that beat's tempo.
 */
function clipSourceRate(clip: TrackClip): number {
    if (clip.type === 'audio' && clip.stretchMode && clip.stretchMode !== 'off') {
        return boundStretchRatio(clip.stretchRatio ?? 1);
    }
    return 1;
}

function shouldCaptureBaseGapSnapshot(clip: TrackClip, rate: number): boolean {
    if (clip.type !== 'audio') {
        return false;
    }
    return clip.audioOffsetSeconds !== undefined || (Boolean(clip.loopEnabled) && rate !== 1);
}

function clipMediaOffsetAt(clip: TrackClip, beat: number, timeline: ResolutionTempoTimeline): number {
    const displacementBeats = beat - clip.startBeat;
    if (displacementBeats === 0) {
        return clipOwnMediaOffset(clip);
    }
    const sourceRate = clipSourceRate(clip);
    if (clip.type !== 'audio' || isTempoConstantBetween(timeline, clip.startBeat, beat)) {
        return clipOwnMediaOffset(clip) + displacementBeats * sourceRate;
    }
    const mediaSeconds =
        clipEntrySeconds(timeline, clip.startBeat, clip.audioOffsetBeats ?? 0) +
        (timeline.secondsAtBeat(beat) - timeline.secondsAtBeat(clip.startBeat)) * sourceRate;
    return (mediaSeconds * timeline.tempoAtBeat(beat)) / 60;
}

/** A pass saved before placement existed, or any MIDI pass. */
function legacyPassMedia(clip: TrackClip, sourceOffsetBeats: number, timeline: ResolutionTempoTimeline): TakeMedia {
    const mediaOriginBeat = clip.startBeat - sourceOffsetBeats;
    const sourceRate = clipSourceRate(clip);
    return {
        earliestBeat: clip.startBeat,
        sourceStartBeat: mediaOriginBeat,
        offsetAt: (beat) => {
            const elapsedBeats = beat - clip.startBeat;
            if (elapsedBeats === 0 && sourceOffsetBeats === 0) {
                return clipOwnMediaOffset(clip);
            }
            if (clip.type !== 'audio' || isTempoConstantBetween(timeline, clip.startBeat, beat)) {
                return clipOwnMediaOffset(clip) + sourceOffsetBeats + elapsedBeats * sourceRate;
            }
            const passSeconds = clipEntrySeconds(
                timeline,
                clip.startBeat,
                (clip.audioOffsetBeats ?? 0) + sourceOffsetBeats
            );
            const mediaSeconds =
                passSeconds + (timeline.secondsAtBeat(beat) - timeline.secondsAtBeat(clip.startBeat)) * sourceRate;
            return (mediaSeconds * timeline.tempoAtBeat(beat)) / 60;
        },
    };
}

/** Use the known linear span before inverting a render's whole-sample steps. */
function beatAfterSourceSeconds(
    fromBeat: number,
    sourceSeconds: number,
    timeline: ResolutionTempoTimeline,
    sourceRate: number
): number {
    const constantTempoBeat = fromBeat + (sourceSeconds * timeline.tempoAtBeat(fromBeat)) / (60 * sourceRate);
    if (isTempoConstantBetween(timeline, fromBeat, constantTempoBeat)) {
        return constantTempoBeat;
    }
    return timeline.beatAtSeconds(timeline.secondsAtBeat(fromBeat) + sourceSeconds / sourceRate);
}

/** The beat a clip's media reaches `anchorSeconds` on. */
function beatAtClipMediaSeconds(
    clip: TrackClip,
    anchorSeconds: number,
    timeline: ResolutionTempoTimeline,
    sourceRate: number
): number {
    const entrySeconds = clipEntrySeconds(timeline, clip.startBeat, clip.audioOffsetBeats ?? 0);
    return beatAfterSourceSeconds(clip.startBeat, anchorSeconds - entrySeconds, timeline, sourceRate);
}

/** A placed audio pass, held in media seconds. */
function placedPassMedia(
    clip: TrackClip,
    anchorSeconds: number,
    depthSeconds: number,
    sourceEndSeconds: number | undefined,
    timeline: ResolutionTempoTimeline
): TakeMedia {
    const sourceRate = clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
    const passStartBeat = beatAtClipMediaSeconds(clip, anchorSeconds, timeline, sourceRate);
    const passStartTempo = timeline.tempoAtBeat(passStartBeat);
    const depthBeats = (depthSeconds * passStartTempo) / 60;
    const media: TakeMedia = {
        earliestBeat: Math.max(clip.startBeat, passStartBeat),
        sourceStartBeat: passStartBeat - depthBeats / sourceRate,
        offsetAt: (beat) => {
            if (isTempoConstantBetween(timeline, passStartBeat, beat)) {
                return depthBeats + (beat - passStartBeat) * sourceRate;
            }
            const mediaSeconds =
                depthSeconds + (timeline.secondsAtBeat(beat) - timeline.secondsAtBeat(passStartBeat)) * sourceRate;
            return (mediaSeconds * timeline.tempoAtBeat(beat)) / 60;
        },
        offsetSecondsAt: (beat) => {
            if (isTempoConstantBetween(timeline, passStartBeat, beat)) {
                return depthSeconds + (((beat - passStartBeat) * 60) / passStartTempo) * sourceRate;
            }
            return depthSeconds + (timeline.secondsAtBeat(beat) - timeline.secondsAtBeat(passStartBeat)) * sourceRate;
        },
    };
    if (sourceEndSeconds !== undefined) {
        const passEndBeat = beatAfterSourceSeconds(
            passStartBeat,
            sourceEndSeconds - depthSeconds,
            timeline,
            sourceRate
        );
        media.latestBeatAt = (beat) => {
            const entrySeconds = clipEntrySeconds(timeline, beat, media.offsetAt(beat));
            const remainingSourceSeconds = sourceEndSeconds - entrySeconds;
            if (remainingSourceSeconds <= 0) {
                return beat;
            }
            const fragmentEndBeat = beatAfterSourceSeconds(beat, remainingSourceSeconds, timeline, sourceRate);
            return Math.min(passEndBeat, fragmentEndBeat);
        };
    }
    return media;
}

function resolveTakeMedia(take: Take, clip: TrackClip, timeline: ResolutionTempoTimeline): TakeMedia | null {
    if (clip.type === 'audio') {
        const physical = resolveAudioTakeSource(take, clip, timeline);
        if (physical && 'status' in physical) {
            return null;
        }
        if (physical) {
            return physical;
        }
    }
    if (take.sourceOffsetBeats === undefined) {
        return {
            earliestBeat: clip.startBeat,
            sourceStartBeat: clip.startBeat,
            offsetAt: (beat) => clipMediaOffsetAt(clip, beat, timeline),
        };
    }
    if (clip.type !== 'audio' || take.passAnchorSeconds === undefined || take.passDepthSeconds === undefined) {
        return legacyPassMedia(clip, take.sourceOffsetBeats, timeline);
    }
    return placedPassMedia(clip, take.passAnchorSeconds, take.passDepthSeconds, take.passSourceEndSeconds, timeline);
}

/**
 * Every consumer enters a fragment's material using the offset field alone, so
 * the fragment carries its whole distance from the media origin. A fragment
 * already on the clip's own offset leaves the clip untouched.
 */
function withMediaOffsetBeats(clip: TrackClip, offsetBeats: number): TrackClip {
    if (clip.type === 'audio') {
        if (offsetBeats === (clip.audioOffsetBeats ?? 0)) {
            return clip;
        }
        return { ...clip, audioOffsetBeats: offsetBeats };
    }
    if (offsetBeats === (clip.midiOffsetBeats ?? 0)) {
        return clip;
    }
    return { ...clip, midiOffsetBeats: offsetBeats };
}

function selectedAudioSource(
    region: TakeLaneStoreState['lanes'][number]['activeCompRegions'][number],
    take: Take,
    clip: TrackClip,
    media: NonNullable<ReturnType<typeof resolveTakeMedia>>,
    overlapStart: number,
    timeline: ResolutionTempoTimeline
): ReturnType<typeof audioSourceSnapshotAtBeat> | ReturnType<typeof audioTakeFragmentSource> {
    if (clip.type !== 'audio') {
        return null;
    }
    if (region.audioSource && take.passAnchorSeconds === undefined) {
        const rate = clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
        return audioSourceSnapshotAtBeat(
            region.audioSource,
            overlapStart,
            rate,
            clip.loopEnabled ?? false,
            timeline.secondsAtBeat
        );
    }
    if (hasCanonicalAudioTakeSource(take, clip) && media.offsetSecondsAt) {
        return audioTakeFragmentSource(media.offsetSecondsAt(overlapStart), overlapStart);
    }
    return null;
}

/**
 * The beat a comped take counts its loop occurrences from. Live takes count
 * from their media origin in the clip they sit on. A frozen take keeps the
 * origin it was captured with, so a split or Delete Time that re-homes it onto
 * another clip never restarts the count.
 */
function takeOccurrenceOriginBeat(
    take: TakeLaneStoreState['lanes'][number]['takes'][number],
    media: TakeMedia
): number {
    if (take.midiSource === undefined) {
        return media.sourceStartBeat;
    }
    return frozenMidiTakeOccurrenceOriginBeat(take.midiSource);
}

function selectedTakeCutEdges(
    sourceClip: Pick<TrackClip, 'startBeat' | 'endBeat'>,
    take: Take,
    overlapStart: number,
    overlapEnd: number
): { start: boolean; end: boolean } {
    const shifted =
        take.sourceOffsetBeats !== undefined ||
        take.sourceOffsetSeconds !== undefined ||
        take.passAnchorSeconds !== undefined;
    return {
        start: overlapStart > sourceClip.startBeat || shifted,
        end: overlapEnd < sourceClip.endBeat || shifted,
    };
}

function resolveSelectedTakeRegion(
    region: TakeLaneStoreState['lanes'][number]['activeCompRegions'][number],
    lane: TakeLaneStoreState['lanes'][number],
    clips: Track['clips'],
    timeline: ResolutionTempoTimeline
): ResolvedClip | null {
    const take = lane.takes.find((candidate) => candidate.id === region.takeId);
    if (!take) {
        return null;
    }
    const sourceClip = clips.find((clip) => clip.id === take.clipId);
    if (!sourceClip) {
        return null;
    }
    const media = resolveTakeMedia(take, sourceClip, timeline);
    if (!media) {
        return null;
    }
    const overlapStart = Math.max(region.startBeat, media.earliestBeat);
    const overlapEnd = Math.min(region.endBeat, sourceClip.endBeat, media.latestBeatAt?.(overlapStart) ?? Infinity);
    if (overlapStart >= overlapEnd) {
        return null;
    }

    // A comped take fragment's media basis is the take's own: `offsetAt`
    // names what sounds at the region head in take coordinates, so the
    // offset carried below enters that basis at relative 0 and the source
    // clip's loop anchor has no meaning in it — the take's offset never
    // accumulated the anchor's trim advance. Carried through, the loop-window
    // readers derive advance = fragmentStart − anchor from the fragment and
    // pull the read off the comped material onto an earlier pass's. The anchor
    // is therefore stripped and the fragment reads the pre-anchor law — window
    // opening at its own offset. Gap fragments below keep the anchor: their
    // offset advances with the same beat as the window, so the source's region
    // law holds there unchanged.
    const takeFragment = withMediaOffsetBeats(sourceClip, media.offsetAt(overlapStart));
    if (take.midiSource !== undefined && !isFrozenMidiTakeSource(take.midiSource)) {
        throw new Error('Invalid frozen MIDI take source');
    }
    if (
        sourceClip.type === 'midi' &&
        Object.hasOwn(take, 'recordingPassIndex') &&
        (!Number.isSafeInteger(take.recordingPassIndex) || (take.recordingPassIndex ?? -1) < 0)
    ) {
        throw new Error('Invalid MIDI take recording pass index');
    }
    const { loopOriginBeat: _sourceLoopOrigin, ...takeFragmentBasis } = takeFragment;
    const audioSource = selectedAudioSource(region, take, sourceClip, media, overlapStart, timeline);
    const fragment: ResolvedClip = {
        ...takeFragmentBasis,
        ...audioSource,
        startBeat: overlapStart,
        endBeat: overlapEnd,
        regionStartBeat: overlapStart,
        regionEndBeat: overlapEnd,
        sourceStartBeat: takeOccurrenceOriginBeat(take, media),
    };
    if (sourceClip.type === 'midi' && take.recordingPassIndex !== undefined) {
        fragment.midiTakeRecordingPassIndex = take.recordingPassIndex;
    }
    if (sourceClip.type === 'midi' && take.midiSource) {
        fragment.midiTakeSource = take.midiSource;
        fragment.midiTakeId = take.id;
    }
    return applyCompFragmentFades(fragment, {
        source: sourceClip,
        span: { startBeat: overlapStart, endBeat: overlapEnd },
        cut: selectedTakeCutEdges(sourceClip, take, overlapStart, overlapEnd),
        timeline,
    });
}

function resolveEffectiveCompRegions(
    lane: TakeLaneStoreState['lanes'][number],
    clips: Track['clips']
): TakeLaneStoreState['lanes'][number]['activeCompRegions'] {
    if (lane.activeCompRegions.length > 0) {
        return lane.activeCompRegions;
    }
    const clipsById = new Map(clips.map((clip) => [clip.id, clip]));
    const regions: TakeLaneStoreState['lanes'][number]['activeCompRegions'] = [];
    for (const take of lane.takes) {
        if (!take.selected || take.endBeat <= take.startBeat) {
            continue;
        }
        const sourceClip = clipsById.get(take.clipId);
        if (sourceClip === undefined) {
            continue;
        }
        const startBeat = Math.max(take.startBeat, sourceClip.startBeat);
        const endBeat = Math.min(take.endBeat, sourceClip.endBeat);
        if (startBeat >= endBeat) {
            continue;
        }
        regions.push({ startBeat, endBeat, takeId: take.id });
    }
    return regions.sort((left, right) => left.startBeat - right.startBeat);
}

function resolveOfflineBaseGapWindow(
    clip: TrackClip,
    window: ReturnType<typeof partitionAudioSourceTiles>[number],
    timeline: ResolutionTempoTimeline
): ResolvedClip {
    const rate = clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
    let snapshot = window.audioSource ?? null;
    if (snapshot === null && shouldCaptureBaseGapSnapshot(clip, rate)) {
        snapshot = captureAudioSourceSnapshot(
            clip,
            clip.loopLength ?? clip.endBeat - clip.startBeat,
            timeline.tempoAtBeat(clip.startBeat)
        );
    }
    let source: ReturnType<typeof audioSourceSnapshotAtBeat> = null;
    if (snapshot) {
        source = audioSourceSnapshotAtBeat(
            snapshot,
            window.startBeat,
            rate,
            clip.loopEnabled ?? false,
            timeline.secondsAtBeat
        );
    }
    const fragment: ResolvedClip = {
        ...withMediaOffsetBeats(clip, clipMediaOffsetAt(clip, window.startBeat, timeline)),
        ...source,
        startBeat: window.startBeat,
        endBeat: window.endBeat,
        regionStartBeat: window.startBeat,
        regionEndBeat: window.endBeat,
        sourceStartBeat: resolveLoopAnchoredStartBeat({
            startBeat: clip.startBeat,
            loopOriginBeat: clip.loopOriginBeat,
            loopEnabled: clip.loopEnabled ?? false,
        }),
    };
    return applyCompFragmentFades(fragment, {
        source: clip,
        span: { startBeat: window.startBeat, endBeat: window.endBeat },
        cut: { start: window.startBeat > clip.startBeat, end: window.endBeat < clip.endBeat },
        timeline,
    });
}

function resolveBaseGapClips(
    clips: Track['clips'],
    lane: TakeLaneStoreState['lanes'][number],
    effectiveRegions: TakeLaneStoreState['lanes'][number]['activeCompRegions'],
    timeline: ResolutionTempoTimeline
): ResolvedClip[] {
    const resolvedClips: ResolvedClip[] = [];
    for (const clip of clips) {
        for (const gap of compBaseGapWindows(clip, effectiveRegions)) {
            const windows = partitionAudioSourceTiles(
                clip.id,
                gap.startBeat,
                gap.endBeat,
                clip.type === 'audio' ? (lane.baseGapAudioSources ?? []) : []
            );
            for (const window of windows) {
                resolvedClips.push(resolveOfflineBaseGapWindow(clip, window, timeline));
            }
        }
    }
    return resolvedClips;
}

/**
 * The clip set a track actually plays: comped takes where a take lane has
 * effective comp regions (explicit regions, or selected takes whose source
 * clips are in the collection), gap fills where the original clip still shows
 * through, and the clips unchanged when no comping applies.
 *
 * Shared by both renderers: the Web Audio scheduler (`scheduleTrackClips`) and
 * the native export path must schedule exactly the
 * same clip set — comped takes and gap fills included — for the two to be
 * interchangeable. `timeline` is the tempo map the caller's readers convert
 * each resolved offset against: a render passes its own, and a live producer
 * reads the session's.
 */
export function resolveTrackClipsWithComping(
    trackId: string,
    clips: Track['clips'],
    laneState = takeLaneStore.value,
    timeline: ResolutionTempoTimeline = liveTempoTimeline
): ResolvedClip[] {
    if (!laneState) {
        return clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            // The pass count measures from the loop anchor, not the current
            // placement: a start trim must not re-roll which passes sound.
            // Unanchored clips anchor at their current start, which is exactly
            // the pre-anchor reading.
            sourceStartBeat: resolveLoopAnchoredStartBeat({
                startBeat: clip.startBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
            }),
        }));
    }

    const lane = laneState.lanes.find((takeLane) => takeLane.trackId === trackId);
    const effectiveRegions = lane ? resolveEffectiveCompRegions(lane, clips) : [];
    if (!lane || (effectiveRegions.length === 0 && !lane.baseGapAudioSources?.length)) {
        return clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            // The pass count measures from the loop anchor, not the current
            // placement: a start trim must not re-roll which passes sound.
            // Unanchored clips anchor at their current start, which is exactly
            // the pre-anchor reading.
            sourceStartBeat: resolveLoopAnchoredStartBeat({
                startBeat: clip.startBeat,
                loopOriginBeat: clip.loopOriginBeat,
                loopEnabled: clip.loopEnabled ?? false,
            }),
        }));
    }

    const resolvedClips: ResolvedClip[] = [];

    for (const region of effectiveRegions) {
        const fragment = resolveSelectedTakeRegion(region, lane, clips, timeline);
        if (fragment) {
            resolvedClips.push(fragment);
        }
    }
    resolvedClips.push(...resolveBaseGapClips(clips, lane, effectiveRegions, timeline));

    return resolvedClips.sort((leftClip, rightClip) => leftClip.startBeat - rightClip.startBeat);
}
