import { activeRecordingRef, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { stageRecordingTake } from '#/modules/Arrangement/useCases';

import { type TransportState } from '../../models/TransportState';
import { playheadWrapCountRef } from '../../stores/playheadWrapCountRef';

type LoopWrapTakeBoundary = {
    planned?: boolean;
    startBeat?: number;
    endBeat?: number;
    nextPassStartBeat?: number;
    deferredClock?: boolean;
    laterClosedPasses?: number;
};

type LoopWrapTakeKinds = 'all' | 'audio' | 'midi';

type TrackSnapshot = NonNullable<typeof trackStore.value>['tracks'][number];
type TakeLaneSnapshot = NonNullable<typeof takeLaneStore.value>['lanes'][number];
type FinalizeClock = NonNullable<ReturnType<typeof stageRecordingTake>>;

function resolveClosedMidiPassIndex(boundary: Pick<LoopWrapTakeBoundary, 'planned' | 'laterClosedPasses'>): number {
    const countedPasses = playheadWrapCountRef.current - activeRecordingRef.startWrapCount;
    if (boundary.planned) {
        return countedPasses;
    }
    return countedPasses - 1 - (boundary.laterClosedPasses ?? 0);
}

function applyMidiPassIdentity(input: {
    stagedTake: Parameters<typeof stageRecordingTake>[0];
    lane: TakeLaneSnapshot | undefined;
    clipId: string;
    passIndex: number;
    boundary: Pick<LoopWrapTakeBoundary, 'planned' | 'laterClosedPasses'>;
}): void {
    input.stagedTake.recordingPassIndex = input.passIndex;
    // MIDI wraps stage only after the pass closes (at the sounded seam,
    // a late wrap, or a jump), so the wrap count names the closed pass
    // less any later passes closed on the same tick. If a pass take
    // already exists for that index, retime it instead of doubling it.
    // A late wrap that crossed several seams counted them all before
    // staging its passes in order, so the earlier ones close the
    // passes before the last counted.
    const closedPassIndex = resolveClosedMidiPassIndex(input.boundary);
    const stagedPassTake = input.lane?.takes.find(
        (take) =>
            take.clipId === input.clipId &&
            take.sourceOffsetBeats !== undefined &&
            take.recordingPassIndex === closedPassIndex
    );
    if (stagedPassTake) {
        input.stagedTake.replacedTakeId = stagedPassTake.id;
        input.stagedTake.recordingPassIndex = closedPassIndex;
    }
}

function matchesTrackKind(trackKind: TrackSnapshot['kind'], kinds: LoopWrapTakeKinds): boolean {
    if (kinds === 'audio') {
        return trackKind === 'audio';
    }
    if (kinds === 'midi') {
        return trackKind !== 'audio';
    }
    return true;
}

function resolvePassSourceOffsetBeats(current: TransportState, clipStartBeat: number, passIndex: number): number {
    // Pass 1's media span depends on where recording began:
    // started before the loop, the run-up precedes it, so pass 1
    // begins `loopStart - clip.startBeat` into the buffer and
    // spans a full loop length; started inside the loop, there
    // is no run-up and the first pass is short — it ends when
    // the playhead wraps at loopEnd, so its media length is
    // `loopEnd - clip.startBeat` and pass 2 begins right after
    // it. Later passes always span the full loop length. The
    // offset stays relative to the clip's media origin, which
    // is why the finalization-time latency shift of
    // `clip.startBeat` cannot invalidate it.
    const loopLength = current.loopEnd - current.loopStart;
    const runUpBeats = Math.max(0, current.loopStart - clipStartBeat);
    const startedInsideLoop = clipStartBeat > current.loopStart && clipStartBeat < current.loopEnd;
    const firstPassStart = runUpBeats;
    const firstPassLength = startedInsideLoop ? current.loopEnd - clipStartBeat : loopLength;
    return firstPassStart + (passIndex === 0 ? 0 : firstPassLength + (passIndex - 1) * loopLength);
}

function buildStagedWrapTake(input: {
    trackId: string;
    clipId: string;
    clipStartBeat: number;
    takeNum: number;
    passIndex: number;
    current: TransportState;
    passEndContextSeconds: number;
    boundary: LoopWrapTakeBoundary;
}): Parameters<typeof stageRecordingTake>[0] {
    const { trackId, clipId, clipStartBeat, takeNum, passIndex, current, passEndContextSeconds, boundary } = input;
    const sourceOffsetBeats = resolvePassSourceOffsetBeats(current, clipStartBeat, passIndex);
    // Every wrap take is provisional: the whole recording — audio
    // or MIDI — commits as the one entry its terminal callback (or
    // `stopRecording`) opens rather than one entry per pass.
    return {
        trackId,
        clipId,
        name: `Take ${takeNum}`,
        startBeat: boundary.startBeat ?? current.loopStart,
        endBeat: boundary.endBeat ?? current.loopEnd,
        sourceOffsetBeats,
        plannedPassEnd: boundary.planned,
        nextPassStartBeat: boundary.nextPassStartBeat,
        passEndContextSeconds: boundary.deferredClock ? undefined : passEndContextSeconds,
    };
}

function stageTrackLoopWrapTake(input: {
    track: TrackSnapshot;
    recordingClipIds: ReadonlySet<string>;
    current: TransportState;
    passEndContextSeconds: number;
    boundary: LoopWrapTakeBoundary;
}): FinalizeClock | undefined {
    const { track, recordingClipIds, current, passEndContextSeconds, boundary } = input;
    // The take must reference the clip that is actually recording
    // this pass. A synthesized clipId matches no clip in the
    // store, and comp resolution silently skips a take whose
    // clip lookup fails — so loop-recorded takes never reached
    // the comp at all. One clip records across every pass until
    // stopRecording; each wrap take names that clip.
    const recordingClip = track.clips.find((clip) => recordingClipIds.has(clip.id));
    if (!recordingClip) {
        return undefined;
    }
    const lane = takeLaneStore.value?.lanes.find((candidate) => candidate.trackId === track.id);
    const takeNum = (lane?.takes.length ?? 0) + 1;
    // Each pass needs its own identity inside the one
    // continuously recorded clip: every wrap take names the
    // same clipId and bounds, so without a per-take source
    // offset comp resolution would read the first pass's PCM
    // for every take. The initial take (from `startRecording`)
    // is pass 1 at the clip origin; each take already minted
    // for THIS recording marks one more completed pass.
    const priorPassTakes = lane?.takes.filter((take) => recordingClipIds.has(take.clipId)).length ?? 0;
    const passIndex = Math.max(0, priorPassTakes - 1);
    const stagedTake = buildStagedWrapTake({
        trackId: track.id,
        clipId: recordingClip.id,
        clipStartBeat: recordingClip.startBeat,
        takeNum,
        passIndex,
        current,
        passEndContextSeconds,
        boundary,
    });
    if (track.kind === 'midi') {
        applyMidiPassIdentity({ stagedTake, lane, clipId: recordingClip.id, passIndex, boundary });
    }
    const finalizeClock = stageRecordingTake(stagedTake);
    return boundary.deferredClock && finalizeClock ? finalizeClock : undefined;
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
    boundary: LoopWrapTakeBoundary = {},
    kinds: LoopWrapTakeKinds = 'all'
): Array<FinalizeClock> {
    const finalizeClocks: Array<FinalizeClock> = [];
    // A punch can open or close inside this tick; its entry snapshot is stale.
    // The owner ref records exactly which clips still cross this boundary.
    const recordingClipIds = new Set(activeRecordingRef.current);
    if (recordingClipIds.size === 0) {
        return finalizeClocks;
    }
    const armedTracks = trackStore.value?.tracks.filter((track) => track.armed) ?? [];
    for (const track of armedTracks) {
        if (!matchesTrackKind(track.kind, kinds)) {
            continue;
        }
        const finalizeClock = stageTrackLoopWrapTake({
            track,
            recordingClipIds,
            current,
            passEndContextSeconds,
            boundary,
        });
        if (finalizeClock) {
            finalizeClocks.push(finalizeClock);
        }
    }
    return finalizeClocks;
}
