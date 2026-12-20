import { transportStore } from '#/modules/Transport/stores';

import { getTrackState } from '../../repositories/track/getTrackState';
import { activeRecordingRef, type RecordingMidiAdmission } from '../../stores/activeRecordingRef';

import { readRecordingClipOwner } from './readRecordingClipOwner';
import { recordingCommitGroups } from './recordingCommitGroup';
import { recordingMidiBound } from './recordingMidiBound';
import { recordingMidiSourceBeatAt } from './recordingMidiSourceBeatAt';
import { recordingPassIndex } from './recordingPassIndex';
import { takeOwnsRecordingRoot } from './takeOwnsRecordingRoot';

type EventPosition = { beat: number; passIndex: number };

export function admitRecordingMidiNoteOn(input: {
    trackId: string;
    channel: number;
    note: number;
    velocity: number;
    audioTime: number;
    position: EventPosition;
    initialExpression?: RecordingMidiAdmission['initialExpression'];
    /**
     * Placement `resolveRecordingPlacement` picks for the raw admitted beat; an
     * overdub accepts only its own captured target and shares this coordinate.
     */
    overdubPlacement?: RecordingMidiAdmission['overdubPlacement'];
}): RecordingMidiAdmission | null {
    if (!recordingCommitGroups.reconcileAdmission(undefined, input.trackId)) {
        return null;
    }
    if (
        transportStore.value?.isRecording !== true ||
        !takeOwnsRecordingRoot() ||
        recordingMidiBound.excludes(input.audioTime, input.trackId)
    ) {
        return null;
    }
    const track = getTrackState()?.tracks.find((candidate) => candidate.id === input.trackId && candidate.armed);
    let clip = track?.clips.find(
        (candidate) => candidate.type === 'midi' && activeRecordingRef.current.includes(candidate.id)
    );
    let overdubAdmission = false;
    if (!clip && track && transportStore.value?.overdubEnabled) {
        const targets = (activeRecordingRef.overdubTargets ?? []).filter((target) => target.trackId === track.id);
        const liveTargets = targets.flatMap((target) => {
            const owner = readRecordingClipOwner(target.clipId);
            if (
                owner?.trackId !== target.trackId ||
                owner.kind !== 'midi' ||
                owner.clip.type !== 'midi' ||
                owner.incarnation !== target.incarnation
            ) {
                return [];
            }
            const live = track.clips.find((candidate) => candidate.id === target.clipId && candidate.type === 'midi');
            return live ? [live] : [];
        });
        clip = liveTargets.find((candidate) => candidate.id === input.overdubPlacement?.clipId);
        overdubAdmission = clip !== undefined;
    }
    if (
        !clip ||
        !Number.isFinite(input.audioTime) ||
        recordingMidiBound.excludes(input.audioTime, input.trackId, clip.id)
    ) {
        return null;
    }
    const overdubPlacement = overdubAdmission ? input.overdubPlacement : undefined;
    const onsetSourceBeat = overdubPlacement
        ? overdubPlacement.clipBeat
        : recordingMidiSourceBeatAt(clip.id, input.position);
    if (onsetSourceBeat === null) {
        return null;
    }
    let onsetPassIndex: number | undefined;
    if (!overdubAdmission) {
        const passIndex = recordingPassIndex(input.position);
        if (passIndex === null) {
            return null;
        }
        onsetPassIndex = passIndex;
    }
    const admitted: RecordingMidiAdmission = {
        id: crypto.randomUUID(),
        clipId: clip.id,
        trackId: input.trackId,
        channel: input.channel,
        note: input.note,
        velocity: input.velocity,
        onsetAudioTime: input.audioTime,
        onsetSourceBeat,
    };
    if (onsetPassIndex !== undefined) {
        admitted.onsetPassIndex = onsetPassIndex;
    }
    if (input.initialExpression) {
        admitted.initialExpression = Object.assign({}, input.initialExpression);
    }
    if (overdubPlacement) {
        admitted.overdubPlacement = { ...overdubPlacement };
    }
    activeRecordingRef.midiAdmissions.push(admitted);
    return admitted;
}
