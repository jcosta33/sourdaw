import { takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { stageRecordingTake } from '#/modules/Arrangement/useCases';

import { type TransportState } from '../../models/TransportState';

import { applyMidiPassIdentity } from './applyMidiPassIdentity';
import { getOwnedRecordingClipIds } from './getOwnedRecordingClipIds';

export function unstagedAudioClipIds(stagedAudioClipIds?: ReadonlySet<string>): Set<string> {
    return new Set(getOwnedRecordingClipIds().filter((id) => !stagedAudioClipIds?.has(id)));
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
    boundary: {
        planned?: boolean;
        startBeat?: number;
        endBeat?: number;
        nextPassStartBeat?: number;
        deferredClock?: boolean;
        laterClosedPasses?: number;
        onlyClipIds?: ReadonlySet<string>;
        recordStagedAudioClipIds?: Set<string>;
    } = {},
    kinds: 'all' | 'audio' | 'midi' = 'all'
): Array<NonNullable<ReturnType<typeof stageRecordingTake>>> {
    const finalizeClocks: Array<NonNullable<ReturnType<typeof stageRecordingTake>>> = [];
    // A punch can open or close inside this tick; its entry snapshot is stale.
    // The owner ref records exactly which clips still cross this boundary.
    const recordingClipIds = new Set(getOwnedRecordingClipIds());
    if (recordingClipIds.size === 0) {
        return finalizeClocks;
    }
    const armedTracks = trackStore.value?.tracks.filter((time) => time.armed) ?? [];
    for (const track of armedTracks) {
        if ((kinds === 'audio' && track.kind !== 'audio') || (kinds === 'midi' && track.kind === 'audio')) {
            continue;
        }
        // The take must reference the clip that is actually recording
        // this pass. A synthesized clipId matches no clip in the
        // store, and comp resolution silently skips a take whose
        // clip lookup fails — so loop-recorded takes never reached
        // the comp at all. One clip records across every pass until
        // stopRecording; each wrap take names that clip.
        const recordingClip = track.clips.find((clip) => recordingClipIds.has(clip.id));
        if (!recordingClip) {
            continue;
        }
        if (boundary.onlyClipIds && !boundary.onlyClipIds.has(recordingClip.id)) {
            continue;
        }
        const lane = takeLaneStore.value?.lanes.find((length) => length.trackId === track.id);
        const takeNum = (lane?.takes.length ?? 0) + 1;
        // Each pass needs its own identity inside the one
        // continuously recorded clip: every wrap take names the
        // same clipId and bounds, so without a per-take source
        // offset comp resolution would read the first pass's PCM
        // for every take. The initial take (from `startRecording`)
        // is pass 1 at the clip origin; each take already minted
        // for THIS recording marks one more completed pass.
        //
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
        const priorPassTakes = lane?.takes.filter((take) => recordingClipIds.has(take.clipId)).length ?? 0;
        const passIndex = Math.max(0, priorPassTakes - 1);
        const loopLength = current.loopEnd - current.loopStart;
        const runUpBeats = Math.max(0, current.loopStart - recordingClip.startBeat);
        const startedInsideLoop =
            recordingClip.startBeat > current.loopStart && recordingClip.startBeat < current.loopEnd;
        const firstPassStart = runUpBeats;
        const firstPassLength = startedInsideLoop ? current.loopEnd - recordingClip.startBeat : loopLength;
        const sourceOffsetBeats =
            firstPassStart + (passIndex === 0 ? 0 : firstPassLength + (passIndex - 1) * loopLength);
        // Every wrap take is provisional: the whole recording — audio
        // or MIDI — commits as the one entry its terminal callback (or
        // `stopRecording`) opens rather than one entry per pass.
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
        if (boundary.deferredClock && finalizeClock) {
            finalizeClocks.push(finalizeClock);
        }
    }
    return finalizeClocks;
}
