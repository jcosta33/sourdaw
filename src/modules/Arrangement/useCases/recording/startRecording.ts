import {
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { playheadWrapCountRef, transportStore } from '#/modules/Transport/stores';

import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { activeRecordingRef, type RecordingOverdubTarget } from '../../stores/activeRecordingRef';
import { isFrozenTrackRefusingRecording } from '../../stores/frozenTrackRecording';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { type Clip, type Track } from '../../stores/trackStore';
import { getTakeLaneForTrack } from '../comping/getTakeLaneForTrack';

import { readRecordingClipOwner } from './readRecordingClipOwner';
import { recordingCommitGroups } from './recordingCommitGroup';
import { recordingMidiBound } from './recordingMidiBound';
import { recordingOverdubMidiTargets } from './recordingOverdubMidiTargets';
import { recordingPassTiming } from './recordingPassTiming';
import { stageRecordingTake } from './stageRecordingTake';

const recordClipId = 1;
type AudioRecordingClock = { beat: number; contextSeconds: number };

function trackRecordingBeat(kind: Track['kind'], recordBeat: number, audioClock?: AudioRecordingClock | null): number {
    return kind === 'audio' ? (audioClock?.beat ?? recordBeat) : recordBeat;
}

function provisionalRecordingBeat(
    kind: Track['kind'],
    trackRecordBeat: number,
    audioClock?: AudioRecordingClock | null
): number {
    return kind === 'audio' && audioClock ? Math.max(0, trackRecordBeat) : trackRecordBeat;
}

type OverdubTargetCapture = { clipIds: Set<string>; targets: RecordingOverdubTarget[] };

function stageOverdubTargets(
    track: Track,
    recordBeat: number,
    transportState: NonNullable<typeof transportStore.value>,
    capture: OverdubTargetCapture
): boolean {
    if (recordingOverdubMidiTargets(track, recordBeat, transportState).length === 0) {
        return false;
    }
    // An overdub target captures the clip's CRDT object identity, so a pending
    // projected timeline write must land in the document before it is read.
    flushAutomergeStorageWrites();
    // Placement may later select any MIDI clip of the track: the
    // start-beat intersect, a loop rescue, or the nearest clip. Capture
    // every one so the admission can honour the clip placement picked.
    for (const clip of track.clips.filter((candidate) => candidate.type === 'midi')) {
        if (capture.clipIds.has(clip.id)) {
            continue;
        }
        const owner = readRecordingClipOwner(clip.id);
        if (owner?.trackId !== track.id || owner.kind !== 'midi' || owner.clip.type !== 'midi') {
            continue;
        }
        capture.clipIds.add(clip.id);
        capture.targets.push({ clipId: clip.id, trackId: track.id, incarnation: owner.incarnation });
    }
    return true;
}

function createRecordingClip(track: Track, clipId: string, startBeat: number): Clip {
    return {
        id: clipId,
        trackId: track.id,
        name: `Recording ${recordClipId}`,
        startBeat,
        endBeat: startBeat,
        type: track.kind === 'midi' ? 'midi' : 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1.0,
        color: '',
        locked: false,
        muted: false,
    };
}

function audioPassClockFor(
    firstPassClock: (() => number | null) | undefined,
    audioClock: AudioRecordingClock | null | undefined
): (() => number | null) | undefined {
    if (audioClock) {
        return () => audioClock.contextSeconds;
    }
    if (audioClock === null) {
        return () => null;
    }
    return firstPassClock;
}

/**
 * Temporarily points a stale unclosed root witness at the live root while a
 * fresh recording stages, restoring the prior witness if nothing opens or throws.
 */
function withFreshRecordingRoot<Result>(
    shouldSwitch: boolean,
    run: (rootIdentity: string, markCommitted: () => void) => Result
): Result {
    const previousRootIdentity = activeRecordingRef.capturedRootIdentity;
    const currentRootIdentity = captureProjectRootIdentity();
    const state = { committed: false };
    if (shouldSwitch && previousRootIdentity !== null && previousRootIdentity !== currentRootIdentity) {
        activeRecordingRef.capturedRootIdentity = currentRootIdentity;
    }
    try {
        return run(currentRootIdentity, () => {
            state.committed = true;
        });
    } finally {
        if (!state.committed) {
            activeRecordingRef.capturedRootIdentity = previousRootIdentity;
        }
    }
}

/**
 * Open recording clips on every armed, recording-eligible track.
 *
 * Every take a recording opens is provisional: the clip, its take lane, and its
 * takes are staged without history, and `commitRecording` turns the whole result
 * into one entry — from the capture terminal for an audio track, and from
 * `stopRecording` for a MIDI track, whose notes are committed by their own
 * actions. Pushing the ordinary take-lane entries here would leave the lane and
 * the take as separate history above a clip no entry covers.
 *
 * `atBeat` anchors the new clips. Callers that record from a moving transport
 * must pass it: the store's `playheadPosition` is written on discrete events
 * only (start, stop, pause, seek), so during playback it holds the beat
 * playback *started* at, not the live position. Omitting it keeps the
 * stationary behaviour — anchor at the store playhead.
 * `audioClock` retains an audible audio entry as one beat/context pair while
 * MIDI continues to use `atBeat` on its scheduling clock.
 */
function stageRecording(
    atBeat?: number,
    firstPassClock?: () => number | null,
    audioClock?: AudioRecordingClock | null
): Clip[] {
    const trackState = getTrackState();
    const transportState = transportStore.value;
    if (!trackState || !transportState) {
        return [];
    }

    const recordBeat = atBeat ?? transportState.playheadPosition;
    const armedTracks = trackState.tracks.filter(
        (time) => time.armed && getTrackEligibility(time.kind).acceptsRecording && !isFrozenTrackRefusingRecording(time)
    );
    const newClips: Clip[] = [];
    const overdubCapture: OverdubTargetCapture = { clipIds: new Set(), targets: [] };

    withFreshRecordingRoot(armedTracks.length > 0, (currentRootIdentity, markCommitted) => {
        for (const track of armedTracks) {
            // Native audio capture can join a different audible phase from the
            // browser/MIDI scheduler. Retain the entry and clock as one pair.
            const trackRecordBeat = trackRecordingBeat(track.kind, recordBeat, audioClock);
            // The signed audio entry still dates the PCM. Keep the provisional
            // clip and take on the project timeline so they survive projection.
            const startBeat = provisionalRecordingBeat(track.kind, trackRecordBeat, audioClock);
            if (stageOverdubTargets(track, recordBeat, transportState, overdubCapture)) {
                continue;
            }

            const clipId = `rec-clip-${crypto.randomUUID()}`;
            const clip = createRecordingClip(track, clipId, startBeat);
            newClips.push(clip);
            if (clip.type === 'audio') {
                recordingPassTiming.begin(
                    clipId,
                    trackRecordBeat,
                    audioPassClockFor(firstPassClock, audioClock),
                    audioClock === null
                );
            }

            // Take labels count per lane, the way the scheduler's wrap path mints
            // them, so takes on different lanes never share or duplicate labels.
            const takeNum = (getTakeLaneForTrack(track.id)?.takes.length ?? 0) + 1;
            const takeInput: Parameters<typeof stageRecordingTake>[0] = {
                trackId: track.id,
                clipId,
                name: `Take ${takeNum}`,
                startBeat,
                endBeat: startBeat,
            };
            if (track.kind === 'midi') {
                takeInput.recordingPassIndex = 0;
            }
            stageRecordingTake(takeInput);
        }

        if (newClips.length > 0 || overdubCapture.targets.length > 0) {
            if (newClips.length > 0) {
                setTrackState({
                    ...trackState,
                    tracks: trackState.tracks.map((time) => {
                        const clip = newClips.find((context) => context.trackId === time.id);
                        if (!clip) {
                            return time;
                        }
                        return { ...time, clips: [...time.clips, clip] };
                    }),
                });
            }
            // Mark these clips as actively recording so the timeline renderer can
            // grow them visually using the live playhead position.
            activeRecordingRef.current = newClips.map((context) => context.id);
            activeRecordingRef.startWrapCount = playheadWrapCountRef.current;
            activeRecordingRef.startBeat = recordBeat;
            activeRecordingRef.startedLooping = transportState.isLooping;
            activeRecordingRef.passOrigins = new Map();
            activeRecordingRef.midiAdmissions = [];
            activeRecordingRef.overdubTargets = overdubCapture.targets;
            // The take belongs to the root it is opened on (#5517): the Stop
            // finaliser compares against this witness before closing or committing.
            activeRecordingRef.capturedRootIdentity = currentRootIdentity;
            markCommitted();
        }
    });

    return newClips;
}

/** Provisional clip/take birth is one owned publication, without history. The
 * recorder's later terminal still creates the gesture's sole undoable entry. */
export function startRecording(
    atBeat?: number,
    firstPassClock?: () => number | null,
    audioClock?: AudioRecordingClock | null,
    bound?: Parameters<typeof recordingMidiBound.begin>[0]
): Clip[] {
    recordingMidiBound.begin(bound);
    const transaction = runWithAutomergeStorageTransaction(undefined, () =>
        stageRecording(atBeat, firstPassClock, audioClock)
    );
    if (transaction.status === 'threw') {
        recordingMidiBound.clear();
        throw transaction.error;
    }
    try {
        transaction.commit();
        recordingMidiBound.captureMidiTargets(transaction.value, atBeat);
        recordingCommitGroups.begin(bound ? transaction.value : []);
        return transaction.value;
    } catch (error) {
        for (const clip of transaction.value) {
            recordingPassTiming.retire(clip.id);
        }
        activeRecordingRef.current = [];
        activeRecordingRef.overdubTargets = [];
        activeRecordingRef.capturedRootIdentity = null;
        recordingMidiBound.clear();
        throw error;
    }
}
