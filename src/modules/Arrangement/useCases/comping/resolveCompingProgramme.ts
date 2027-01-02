import { frozenMidiTakeOccurrenceOriginBeat, isFrozenMidiTakeSource } from '#/modules/MIDI/stores';
import {
    audioSourceSnapshotAtBeat,
    partitionAudioSourceTiles,
    audioTakeFragmentSource,
    hasCanonicalAudioTakeSource,
} from '#/utils/audioSourceTime';
import { resolveLoopAnchoredStartBeat } from '#/utils/clipLoopOrigin';
import { compBaseGapWindows } from '#/utils/compBaseGapWindows';
import { applyCompFragmentFades } from '#/utils/sliceClipFades';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { type ResolvedClip } from '../../models/ResolvedClip';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { type TakeLaneStoreState } from '../../stores/takeLaneStore';
import { resolveTakeMedia } from '../resolveTakeMedia';
import { withMediaOffsetBeats } from '../withMediaOffsetBeats';

import { resolveCompBaseGapWindow } from './resolveCompBaseGapWindow';
import { resolveEffectiveCompRegions } from './resolveEffectiveCompRegions';

function selectedAudioSource(
    region: TakeLaneStoreState['lanes'][number]['activeCompRegions'][number],
    take: TakeLaneStoreState['lanes'][number]['takes'][number],
    clip: Clip,
    media: NonNullable<ReturnType<typeof resolveTakeMedia>>,
    overlapStart: number,
    timeline: TempoTimeline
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
    media: NonNullable<ReturnType<typeof resolveTakeMedia>>
): number {
    if (take.midiSource === undefined) {
        return media.sourceStartBeat;
    }
    return frozenMidiTakeOccurrenceOriginBeat(take.midiSource);
}

function selectedTakeCutEdges(
    sourceClip: Pick<Clip, 'startBeat' | 'endBeat'>,
    take: TakeLaneStoreState['lanes'][number]['takes'][number],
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
    clips: Clip[],
    timeline: TempoTimeline
): ResolvedClip | null {
    const take = lane.takes.find((candidate) => candidate.id === region.takeId);
    if (!take) {
        return null;
    }
    const sourceClip = clips.find((candidate) => candidate.id === take.clipId);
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
    // accumulated the anchor's trim advance. Carried through, the
    // loop-window readers derive advance = fragmentStart − anchor from the
    // fragment and pull the read off the comped material onto an earlier
    // pass's (#5198: a region one loop past the anchor read pass 1 at
    // buffer 0 instead of pass 3 at buffer 4). The anchor is therefore
    // stripped and the fragment reads the pre-anchor law — window opening
    // at its own offset, exactly the placed media it read before anchoring
    // existed. Gap fragments below keep the anchor: their offset advances
    // with the same beat as the window, so the source's region law holds
    // there unchanged.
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

type CompingWindow = { fromBeat: number; toBeat: number };
type CompingInput = Clip[] | { clips: Clip[]; window: CompingWindow };

function normalizeCompingInput(input: CompingInput): { clips: Clip[]; window?: CompingWindow } {
    return Array.isArray(input) ? { clips: input } : input;
}

function overlapsWindow(clip: Clip, window?: CompingWindow): boolean {
    return !window || (clip.startBeat < window.toBeat && clip.endBeat > window.fromBeat);
}

function projectOrdinaryClips(clips: Clip[], window?: CompingWindow): ResolvedClip[] {
    const resolved: ResolvedClip[] = [];
    for (const context of clips) {
        if (!overlapsWindow(context, window)) {
            continue;
        }
        resolved.push({
            ...context,
            regionStartBeat: context.startBeat,
            regionEndBeat: context.endBeat,
            // A start trim must not reset the loop's pass count (#4988).
            sourceStartBeat: resolveLoopAnchoredStartBeat({
                startBeat: context.startBeat,
                loopOriginBeat: context.loopOriginBeat,
                loopEnabled: context.loopEnabled ?? false,
            }),
        });
    }
    return resolved;
}

function filterResolvedWindow(resolved: ResolvedClip[], window?: CompingWindow): ResolvedClip[] {
    return window ? resolved.filter((clip) => overlapsWindow(clip, window)) : resolved;
}

/** Private value projection used while materializing a prefix's source owners. */
export function resolveCompingProgramme(
    trackId: string,
    input: CompingInput,
    laneState: TakeLaneStoreState | null,
    timeline: TempoTimeline
): ResolvedClip[] {
    const { clips, window } = normalizeCompingInput(input);
    const lane = laneState?.lanes.find((candidate) => candidate.trackId === trackId);
    if (!lane) {
        return projectOrdinaryClips(clips, window);
    }
    const effectiveRegions = resolveEffectiveCompRegions(lane, clips);
    if (effectiveRegions.length === 0 && !lane.baseGapAudioSources?.length) {
        return projectOrdinaryClips(clips, window);
    }

    const resolved: ResolvedClip[] = [];

    for (const region of effectiveRegions) {
        const fragment = resolveSelectedTakeRegion(region, lane, clips, timeline);
        if (fragment) {
            resolved.push(fragment);
        }
    }

    const sortedRegions = effectiveRegions;

    for (const clip of clips) {
        for (const gap of compBaseGapWindows(clip, sortedRegions)) {
            const windows = partitionAudioSourceTiles(
                clip.id,
                gap.startBeat,
                gap.endBeat,
                clip.type === 'audio' ? (lane.baseGapAudioSources ?? []) : []
            );
            for (const window of windows) {
                resolved.push(resolveCompBaseGapWindow(clip, window, timeline));
            }
        }
    }

    resolved.sort((alpha, buffer) => alpha.startBeat - buffer.startBeat);
    return filterResolvedWindow(resolved, window);
}
