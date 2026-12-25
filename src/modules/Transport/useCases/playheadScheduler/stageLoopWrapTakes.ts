import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { stageRecordingTake } from '#/modules/Arrangement/useCases';

import { type TransportState } from '../../models/TransportState';

import { applyMidiPassIdentity } from './applyMidiPassIdentity';
import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';
import { type schedulerSession } from './schedulerSession';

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

function computeWrapPassSourceOffsetBeats(current: TransportState, clipStartBeat: number, passIndex: number): number {
    // Pass 1's media span depends on where recording began: started before the
    // loop, the run-up precedes it, so pass 1 begins `loopStart - clipStartBeat`
    // into the buffer and spans a full loop length; started inside the loop,
    // pass 1 ends at loopEnd and pass 2 begins right after it. Later passes
    // always span the full loop length.
    const loopLength = current.loopEnd - current.loopStart;
    const runUpBeats = Math.max(0, current.loopStart - clipStartBeat);
    const startedInsideLoop = clipStartBeat > current.loopStart && clipStartBeat < current.loopEnd;
    const firstPassLength = startedInsideLoop ? current.loopEnd - clipStartBeat : loopLength;
    if (passIndex === 0) {
        return runUpBeats;
    }
    return runUpBeats + firstPassLength + (passIndex - 1) * loopLength;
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
    const sourceOffsetBeats = computeWrapPassSourceOffsetBeats(current, recordingClip.startBeat, passIndex);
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
    if (track.kind === 'audio' && boundary.recordStagedAudioClipIds) {
        boundary.recordStagedAudioClipIds.add(recordingClip.id);
    }
    return finalizeClock;
}

export function unstagedAudioClipIds(stagedAudioClipIds?: ReadonlySet<string>): Set<string> {
    return new Set(getOwnedRecordingClipIds().filter((id) => !stagedAudioClipIds?.has(id)));
}

export function stageUnstagedSeamAudioTakes(input: {
    current: TransportState;
    seam: NonNullable<typeof schedulerSession.pendingSeam>;
    planned: boolean;
}): void {
    const { current, seam, planned } = input;
    const stagedAudioClipIds = seam.stagedAudioClipIds ?? new Set<string>();
    seam.stagedAudioClipIds = stagedAudioClipIds;
    const unstaged = unstagedAudioClipIds(stagedAudioClipIds);
    if (unstaged.size === 0) {
        return;
    }
    stageLoopWrapTakes(
        current,
        seam.seamAudioTime,
        {
            planned,
            startBeat: seam.destinationBeat,
            endBeat: seam.endBeat,
            onlyClipIds: unstaged,
            recordStagedAudioClipIds: stagedAudioClipIds,
        },
        'audio'
    );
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
        if (!matchesWrapKind(track.kind, kinds)) {
            continue;
        }
        const recordingClip = track.clips.find((clip) => recordingClipIds.has(clip.id));
        if (!recordingClip) {
            continue;
        }
        if (boundary.onlyClipIds && !boundary.onlyClipIds.has(recordingClip.id)) {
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
