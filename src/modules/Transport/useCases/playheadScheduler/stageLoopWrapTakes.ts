import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { stageRecordingTake } from '#/modules/Arrangement/useCases';

import { type TransportState } from '../../models/TransportState';

import { applyMidiPassIdentity } from './applyMidiPassIdentity';
import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';

type WrapKind = 'all' | 'audio' | 'midi';

type WrapBoundary = {
    planned?: boolean;
    startBeat?: number;
    endBeat?: number;
    nextPassStartBeat?: number;
    deferredClock?: boolean;
    laterClosedPasses?: number;
    onlyClipIds?: ReadonlySet<string>;
    recordStagedAudioClipIds?: Set<string>;
    sourceLoopBounds?: Readonly<{ startBeat: number; endBeat: number }>;
};

type Track = NonNullable<typeof trackStore.value>['tracks'][number];
type TrackClip = Track['clips'][number];

function matchesWrapKind(trackKind: string, kinds: WrapKind): boolean {
    if (kinds === 'audio') {
        return trackKind === 'audio';
    }
    if (kinds === 'midi') {
        return trackKind !== 'audio';
    }
    return true;
}

function computeWrapPassSourceOffsetBeats(input: {
    loopStart: number;
    loopEnd: number;
    clipStartBeat: number;
    passIndex: number;
}): number {
    const { loopStart, loopEnd, clipStartBeat, passIndex } = input;
    // Pass 1's media span depends on where recording began: started before the
    // loop, the run-up precedes it, so pass 1 begins `loopStart - clipStartBeat`
    // into the buffer and spans a full loop length; started inside the loop,
    // pass 1 ends at loopEnd and pass 2 begins right after it. Later passes
    // always span the full loop length.
    const loopLength = loopEnd - loopStart;
    const runUpBeats = Math.max(0, loopStart - clipStartBeat);
    const startedInsideLoop = clipStartBeat > loopStart && clipStartBeat < loopEnd;
    const firstPassLength = startedInsideLoop ? loopEnd - clipStartBeat : loopLength;
    if (passIndex === 0) {
        return runUpBeats;
    }
    return runUpBeats + firstPassLength + (passIndex - 1) * loopLength;
}

function recordAudioClipStaged(
    finalizeClock: ReturnType<typeof stageRecordingTake>,
    trackKind: string,
    recordingClipId: string,
    boundary: WrapBoundary
): void {
    if (finalizeClock && trackKind === 'audio' && boundary.recordStagedAudioClipIds) {
        boundary.recordStagedAudioClipIds.add(recordingClipId);
    }
}

function resolveSourceLoopBounds(
    current: TransportState,
    boundary: WrapBoundary
): { loopStart: number; loopEnd: number } {
    return {
        loopStart: boundary.sourceLoopBounds?.startBeat ?? current.loopStart,
        loopEnd: boundary.sourceLoopBounds?.endBeat ?? current.loopEnd,
    };
}

function stageTrackLoopWrapTake(input: {
    track: Track;
    recordingClip: TrackClip;
    recordingClipIds: ReadonlySet<string>;
    current: TransportState;
    passEndContextSeconds: number;
    boundary: WrapBoundary;
}): ReturnType<typeof stageRecordingTake> {
    const { track, recordingClip, recordingClipIds, current, passEndContextSeconds, boundary } = input;
    const lane = takeLaneStore.value?.lanes.find((entry) => entry.trackId === track.id);
    const takeNum = (lane?.takes.length ?? 0) + 1;
    const priorPassTakes = lane?.takes.filter((take) => recordingClipIds.has(take.clipId)).length ?? 0;
    const passIndex = Math.max(0, priorPassTakes - 1);
    const sourceBounds = resolveSourceLoopBounds(current, boundary);
    const sourceOffsetBeats = computeWrapPassSourceOffsetBeats({
        loopStart: sourceBounds.loopStart,
        loopEnd: sourceBounds.loopEnd,
        clipStartBeat: recordingClip.startBeat,
        passIndex,
    });
    // Every wrap take is provisional: the whole recording — audio or MIDI —
    // commits as the one entry its terminal callback (or `stopRecording`) opens
    // rather than one entry per pass.
    const stagedTake: Parameters<typeof stageRecordingTake>[0] = {
        trackId: track.id,
        clipId: recordingClip.id,
        name: `Take ${takeNum}`,
        startBeat: boundary.startBeat ?? current.loopStart,
        endBeat: boundary.endBeat ?? current.loopEnd,
        sourceOffsetBeats,
        plannedPassEnd: boundary.planned,
        nextPassStartBeat: boundary.nextPassStartBeat,
        passEndContextSeconds: boundary.deferredClock ? undefined : passEndContextSeconds,
    };
    if (track.kind === 'midi') {
        applyMidiPassIdentity({ stagedTake, lane, clipId: recordingClip.id, passIndex, boundary });
    }
    const finalizeClock = stageRecordingTake(stagedTake);
    recordAudioClipStaged(finalizeClock, track.kind, recordingClip.id, boundary);
    return finalizeClock;
}

function eligibleRecordingClip(
    track: Track,
    recordingClipIds: ReadonlySet<string>,
    boundary: WrapBoundary,
    kinds: WrapKind
): TrackClip | undefined {
    if (!matchesWrapKind(track.kind, kinds)) {
        return undefined;
    }
    const recordingClip = track.clips.find((clip) => recordingClipIds.has(clip.id));
    if (!recordingClip) {
        return undefined;
    }
    if (boundary.onlyClipIds && !boundary.onlyClipIds.has(recordingClip.id)) {
        return undefined;
    }
    return recordingClip;
}

/**
 * Stage the wrap take for every armed track with a clip that is actively
 * recording. Audio loop wraps stage at the look-ahead horizon (`planned: true`,
 * one seam early) while MIDI loop wraps stage only when a pass closes — at the
 * sounded seam instant, a late wrap, or a jump — so an edit inside the
 * look-ahead never leaves a phantom MIDI pass.
 */
export function stageLoopWrapTakes(
    current: TransportState,
    passEndContextSeconds: number,
    boundary: WrapBoundary = {},
    kinds: WrapKind = 'all'
): Array<NonNullable<ReturnType<typeof stageRecordingTake>>> {
    const finalizeClocks: Array<NonNullable<ReturnType<typeof stageRecordingTake>>> = [];
    // A punch can open or close inside this tick; its entry snapshot is stale.
    // The owner ref records exactly which clips still cross this boundary.
    const recordingClipIds = new Set(getOwnedRecordingClipIds());
    if (recordingClipIds.size === 0) {
        return finalizeClocks;
    }
    const armedTracks = trackStore.value?.tracks.filter((track) => track.armed) ?? [];
    for (const track of armedTracks) {
        const recordingClip = eligibleRecordingClip(track, recordingClipIds, boundary, kinds);
        if (!recordingClip) {
            continue;
        }
        const finalizeClock = stageTrackLoopWrapTake({
            track,
            recordingClip,
            recordingClipIds,
            current,
            passEndContextSeconds,
            boundary,
        });
        if (boundary.deferredClock && finalizeClock) {
            finalizeClocks.push(finalizeClock);
        }
    }
    return finalizeClocks;
}
