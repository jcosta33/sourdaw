import { type TakeLaneStoreState, type Track } from '#/modules/Arrangement/stores';
import { type TempoMapStoreState } from '#/modules/Transport/stores';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

import { type OfflinePpqEndpointProjector } from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { hasPadOutputHost } from '../deviceCapabilities/hasPadOutputHost';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';
import { type ResolutionTempoTimeline } from '../livePlayback/liveTempoTimeline';

import { getFrozenTrackPrintedLatency } from './getFrozenTrackPrintedLatency';
import { resolveTrackClipsWithComping } from './resolveTrackClipsWithComping';
import { type OfflineScheduleTally } from './types';

// Matches `projectOfflineAudioClipPlaybacks.ts`.
const REGION_END_TOLERANCE_SECONDS = 5e-5;

type FrozenBufferCut = { kind: 'uncut' } | { kind: 'skip' } | { kind: 'cut'; cutBufferSec: number };

function resolvePrintedLatencySeconds(
    track: Track,
    frozenBuffer: AudioBuffer,
    compensationInput: LatencyCompensationInput | undefined
): number {
    const recorded = track.freezeState.renderSettings?.printedLatencySeconds;
    if (typeof recorded === 'number' && Number.isFinite(recorded) && recorded >= 0) {
        return recorded;
    }

    const shift = getFrozenTrackPrintedLatency(track.id, compensationInput);
    const sampleRate = track.freezeState.renderSettings?.sampleRate ?? frozenBuffer.sampleRate;
    if (sampleRate > 0 && Number.isFinite(sampleRate)) {
        return Math.round(shift * sampleRate) / sampleRate;
    }
    return shift;
}

function resolveCandidateClips(
    candidate: Track,
    takeLanes: TakeLaneStoreState | null | undefined,
    tempoTimeline: ResolutionTempoTimeline | undefined
): Track['clips'] {
    if (!tempoTimeline) {
        return candidate.clips;
    }
    return resolveTrackClipsWithComping(candidate.id, candidate.clips, takeLanes, tempoTimeline);
}

function collectAudibleClips(
    track: Track,
    allTracks: ReadonlyArray<Track> | undefined,
    takeLanes: TakeLaneStoreState | null | undefined,
    tempoTimeline: ResolutionTempoTimeline | undefined
): Track['clips'] {
    const audibleClips: Track['clips'] = [];
    for (const clip of resolveCandidateClips(track, takeLanes, tempoTimeline)) {
        if (!clip.muted && clip.endBeat > clip.startBeat) {
            audibleClips.push(clip);
        }
    }

    if (hasPadOutputHost(track.devices) && allTracks) {
        for (const child of allTracks) {
            if (child.parentId !== track.id || child.disabled) {
                continue;
            }
            for (const clip of resolveCandidateClips(child, takeLanes, tempoTimeline)) {
                if (!clip.muted && clip.endBeat > clip.startBeat) {
                    audibleClips.push(clip);
                }
            }
        }
    }

    return audibleClips;
}

function resolveFrozenBufferCut(input: {
    track: Track;
    frozenBuffer: AudioBuffer;
    trackStartSec: number;
    regionStartSec: number;
    regionEndSeconds: number | undefined;
    bufferOffset: number;
    defaultTempo: number;
    changes: TempoMapStoreState['changes'];
    sampleRate: number;
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    compensationInput: LatencyCompensationInput | undefined;
    allTracks: ReadonlyArray<Track> | undefined;
    takeLanes: TakeLaneStoreState | null | undefined;
    tempoTimeline: ResolutionTempoTimeline | undefined;
}): FrozenBufferCut {
    const {
        track,
        frozenBuffer,
        trackStartSec,
        regionStartSec,
        regionEndSeconds,
        bufferOffset,
        defaultTempo,
        changes,
        sampleRate,
        projectPpqEndpoints,
        compensationInput,
        allTracks,
        takeLanes,
        tempoTimeline,
    } = input;

    if (regionEndSeconds === undefined || !Number.isFinite(regionEndSeconds)) {
        return { kind: 'uncut' };
    }

    const audibleClips = collectAudibleClips(track, allTracks, takeLanes, tempoTimeline);
    if (audibleClips.length === 0) {
        return track.clips.length === 0 ? { kind: 'uncut' } : { kind: 'skip' };
    }

    const regionEndTimelineSec = regionStartSec + regionEndSeconds;
    let hasInRegionClip = false;
    let earliestPostRegionSec = Number.POSITIVE_INFINITY;

    for (const clip of audibleClips) {
        const projected = projectPpqEndpoints({
            startPpq: clip.startBeat,
            endPpq: clip.endBeat,
            defaultTempo,
            sampleRate,
            changes,
        });
        if (projected.startSeconds < regionEndTimelineSec - REGION_END_TOLERANCE_SECONDS) {
            hasInRegionClip = true;
        }
        if (projected.endSeconds > regionEndTimelineSec + REGION_END_TOLERANCE_SECONDS) {
            earliestPostRegionSec = Math.min(
                earliestPostRegionSec,
                Math.max(regionEndTimelineSec, projected.startSeconds)
            );
        }
    }

    if (!hasInRegionClip) {
        return { kind: 'skip' };
    }

    if (earliestPostRegionSec === Number.POSITIVE_INFINITY) {
        return { kind: 'uncut' };
    }

    const printedLatencySeconds = resolvePrintedLatencySeconds(track, frozenBuffer, compensationInput);
    const cutBufferSec = earliestPostRegionSec - trackStartSec + printedLatencySeconds;
    if (cutBufferSec <= bufferOffset) {
        return { kind: 'skip' };
    }
    if (cutBufferSec >= frozenBuffer.duration - REGION_END_TOLERANCE_SECONDS) {
        return { kind: 'uncut' };
    }

    return { kind: 'cut', cutBufferSec };
}

type ScheduleOfflineFrozenBufferInput = {
    offlineCtx: OfflineAudioContext;
    track: Track;
    frozenBuffer: AudioBuffer;
    /**
     * Where the buffer enters. The device chain is in the samples, so the
     * strip's input stays bypassed — the buffer enters at the pre-fader tap, as
     * live replay does (#4591): the tap sits upstream of every pre-fader send,
     * so the buses keep their feed, and of the fader, so the direct path is
     * unchanged.
     */
    destinationNode: AudioNode;
    regionStartSec: number;
    /**
     * Render-time seconds after which no new event starts, relative to
     * `regionStartSec` and before `warmupDelaySeconds` and
     * `printedLatencySeconds`. Omitted for freeze, bounce, and subgraph renders.
     */
    regionEndSeconds?: number;
    defaultTempo: number;
    changes: TempoMapStoreState['changes'];
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    compensationInput?: LatencyCompensationInput;
    allTracks?: ReadonlyArray<Track>;
    takeLanes?: TakeLaneStoreState | null;
    tempoTimeline?: ResolutionTempoTimeline;
    warmupDelaySeconds?: number;
    tally?: OfflineScheduleTally;
    tallyStartSeconds: number;
};

/**
 * Play a frozen track's baked buffer into its strip, lifted out of
 * `scheduleTrackClips`.
 *
 * Frozen buffers render from the track's earliest clip startBeat
 * (scheduleFrozenTrack), not from timeline 0 — the source is anchored the
 * same way: region exports start (regionStart - trackStart) into the buffer;
 * regions starting before the track content start the buffer later at offset 0.
 *
 * When an offline export supplies `regionEndSeconds`, playback keeps all
 * in-region material (shifted by the buffer's `printedLatencySeconds`, or the
 * frame-quantized legacy fallback from `getFrozenTrackPrintedLatency`) and any
 * pure decay tail past the region end. When audible content extends past the
 * region end, playback stops at `regionEnd` if an audible clip straddles it,
 * or at the earliest post-region clip start when a gap follows `regionEnd`
 * (plus `printedLatencySeconds`), with a closing `MICRO_FADE_SECONDS` ramp.
 */
export function scheduleOfflineFrozenBuffer(input: ScheduleOfflineFrozenBufferInput): void {
    const {
        offlineCtx,
        track,
        frozenBuffer,
        destinationNode,
        regionStartSec,
        regionEndSeconds,
        defaultTempo,
        changes,
        projectPpqEndpoints,
        compensationInput,
        allTracks,
        takeLanes,
        tempoTimeline,
        warmupDelaySeconds = 0,
        tally,
        tallyStartSeconds,
    } = input;
    const trackStartBeat = track.clips.length > 0 ? Math.min(...track.clips.map((clip) => clip.startBeat)) : 0;
    const trackStartSec = projectPpqEndpoints({
        startPpq: trackStartBeat,
        endPpq: trackStartBeat,
        defaultTempo,
        sampleRate: offlineCtx.sampleRate,
        changes,
    }).startSeconds;
    const when = Math.max(0, trackStartSec - regionStartSec) + warmupDelaySeconds;
    const bufferOffset = Math.max(0, regionStartSec - trackStartSec);
    const remaining = frozenBuffer.duration - bufferOffset;
    if (remaining <= 0) {
        return;
    }

    const cut = resolveFrozenBufferCut({
        track,
        frozenBuffer,
        trackStartSec,
        regionStartSec,
        regionEndSeconds,
        bufferOffset,
        defaultTempo,
        changes,
        sampleRate: offlineCtx.sampleRate,
        projectPpqEndpoints,
        compensationInput,
        allTracks,
        takeLanes,
        tempoTimeline,
    });
    if (cut.kind === 'skip') {
        return;
    }

    const source = offlineCtx.createBufferSource();
    source.buffer = frozenBuffer;

    if (cut.kind === 'uncut') {
        source.connect(destinationNode);
        source.start(when, bufferOffset, remaining);
        if (when + remaining > tallyStartSeconds) {
            tally?.scheduledBuffers.push(frozenBuffer);
        }
        return;
    }

    const playDuration = cut.cutBufferSec - bufferOffset;
    const cutEndSec = when + playDuration;
    const cutGain = offlineCtx.createGain();
    cutGain.gain.setValueAtTime(1, Math.max(when, cutEndSec - MICRO_FADE_SECONDS));
    cutGain.gain.linearRampToValueAtTime(0, cutEndSec);
    source.connect(cutGain);
    cutGain.connect(destinationNode);
    source.start(when, bufferOffset, playDuration);
    if (cutEndSec > tallyStartSeconds) {
        tally?.scheduledBuffers.push(frozenBuffer);
    }
}
