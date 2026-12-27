import { transportStore } from '#/modules/Transport/stores';

import { getTrackState } from '../../repositories/track/getTrackState';
import {
    activeRecordingRef,
    type RecordingMidiAdmission,
    type RecordingMidiPlacement,
} from '../../stores/activeRecordingRef';
import { type Track } from '../../stores/trackStore';

import { readRecordingClipOwner } from './readRecordingClipOwner';
import { recordingCommitGroups } from './recordingCommitGroup';
import { recordingMidiBound } from './recordingMidiBound';
import { recordingMidiSourceBeatAt } from './recordingMidiSourceBeatAt';
import { recordingPassIndex } from './recordingPassIndex';
import { takeOwnsRecordingRoot } from './takeOwnsRecordingRoot';

type EventPosition = { beat: number; passIndex: number };

type RecordingMidiNoteOnInput = {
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
};

type RecordingClipChoice =
    { kind: 'opened'; clipId: string } | { kind: 'overdub'; clipId: string; placement: RecordingMidiPlacement };

function chooseRecordingClip(input: RecordingMidiNoteOnInput, track: Track | undefined): RecordingClipChoice | null {
    const opened = track?.clips.find(
        (candidate) => candidate.type === 'midi' && activeRecordingRef.current.includes(candidate.id)
    );
    if (opened) {
        return { kind: 'opened', clipId: opened.id };
    }
    if (!track || !transportStore.value?.overdubEnabled) {
        return null;
    }
    const targets = activeRecordingRef.overdubTargets.filter((target) => target.trackId === track.id);
    const liveClips = targets.flatMap((target) => {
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
    const placement = input.overdubPlacement;
    if (!placement) {
        return null;
    }
    const clip = liveClips.find((candidate) => candidate.id === placement.clipId);
    return clip ? { kind: 'overdub', clipId: clip.id, placement } : null;
}

/** Whether this input belongs to an open recording take that owns its root and has not crossed its bound. */
function recordingTakeAdmits(input: RecordingMidiNoteOnInput): boolean {
    if (!recordingCommitGroups.reconcileAdmission(undefined, input.trackId)) {
        return false;
    }
    return (
        transportStore.value?.isRecording === true &&
        takeOwnsRecordingRoot() &&
        !recordingMidiBound.excludes(input.audioTime, input.trackId)
    );
}

export function admitRecordingMidiNoteOn(input: RecordingMidiNoteOnInput): RecordingMidiAdmission | null {
    if (!recordingTakeAdmits(input)) {
        return null;
    }
    const track = getTrackState()?.tracks.find((candidate) => candidate.id === input.trackId && candidate.armed);
    const choice = chooseRecordingClip(input, track);
    if (!choice) {
        return null;
    }
    if (
        !Number.isFinite(input.audioTime) ||
        recordingMidiBound.excludes(input.audioTime, input.trackId, choice.clipId)
    ) {
        return null;
    }
    let onsetSourceBeat: number | null;
    if (choice.kind === 'overdub') {
        onsetSourceBeat = choice.placement.clipBeat;
    } else {
        onsetSourceBeat = recordingMidiSourceBeatAt(choice.clipId, input.position);
    }
    if (onsetSourceBeat === null) {
        return null;
    }
    let onsetPassIndex: number | undefined;
    if (choice.kind === 'opened') {
        const passIndex = recordingPassIndex(input.position);
        if (passIndex === null) {
            return null;
        }
        onsetPassIndex = passIndex;
    }
    const admitted: RecordingMidiAdmission = {
        id: crypto.randomUUID(),
        clipId: choice.clipId,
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
    if (choice.kind === 'overdub') {
        admitted.overdubPlacement = {
            clipId: choice.placement.clipId,
            clipBeat: choice.placement.clipBeat,
            latencyAdjustedBeat: choice.placement.latencyAdjustedBeat,
            originSeconds: choice.placement.originSeconds,
            defaultTempo: choice.placement.defaultTempo,
            flatTimeline: choice.placement.flatTimeline,
        };
    }
    activeRecordingRef.midiAdmissions.push(admitted);
    return admitted;
}
