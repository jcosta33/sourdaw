import { getTrackState } from '../../repositories/track/getTrackState';
import { activeRecordingRef } from '../../stores/activeRecordingRef';

import { recordingCommitGroups } from './recordingCommitGroup';
import { sourceBeat } from './sourceBeat';
import { takeOwnsRecordingRoot } from './takeOwnsRecordingRoot';

type EventPosition = { beat: number; passIndex: number };

export function recordingMidiSourceBeatAt(clipId: string, position: EventPosition): number | null {
    const overdubTarget = (activeRecordingRef.overdubTargets ?? []).some((target) => target.clipId === clipId);
    if (
        !takeOwnsRecordingRoot() ||
        !recordingCommitGroups.reconcileAdmission(clipId) ||
        (!activeRecordingRef.current.includes(clipId) && !overdubTarget)
    ) {
        return null;
    }
    const clip = getTrackState()
        ?.tracks.flatMap((track) => track.clips)
        .find((candidate) => candidate.id === clipId);
    if (!clip) {
        return null;
    }
    if (overdubTarget) {
        // An overdub into an existing clip is not a cycle take: its rows live in
        // clip-relative beats, and the position is already folded onto the loop.
        return Math.max(0, position.beat - (clip.startBeat - (clip.midiOffsetBeats ?? 0)));
    }
    // The stored source includes the capture's latency lead-in. Subtract its
    // actual origin before clamping, so a compensated downbeat remains present.
    return sourceBeat(clip.startBeat - (clip.midiOffsetBeats ?? 0), position);
}
