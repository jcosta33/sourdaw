import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { transportStore } from '#/modules/Transport/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationPoint } from '../../models/Automation';
import { automationStore } from '../../stores/automationStore';

import { commitRecordedPass } from './commitRecordedPass';
import { findRecordingLaneId } from './findRecordingLaneId';
import { latencyCompensatedBeat } from './latencyCompensatedBeat';
import { makeKey } from './makeKey';
import { isGainWriteCaptureHeld } from './retainedGainWritePasses';
import { captureGainWriteIdentity } from './captureGainWriteIdentity';
import { retireRecordingSession } from './retireRecordingSession';
import {
    type RecordingLanePin,
    type RecordingSession,
    RECORDING_MODES,
    activeRecording,
    pendingOwners,
    pendingPoints,
    touchActive,
} from './recordingSessionState';

type RecordingProducer = { key: string; lanePin: RecordingLanePin };
type RecordingSample = {
    trackId: string;
    parameterId: string;
    value: number;
    beat: number;
    recordingOwner?: symbol;
    nativeLoopWraps?: number;
    producer?: RecordingProducer;
};

function recordingKey(trackId: string, parameterId: string, producer: RecordingProducer | undefined): string | null {
    if (!producer) {
        return makeKey(trackId, parameterId);
    }
    if (!producer.lanePin.isEligible()) {
        return null;
    }
    return producer.key;
}

function recordingSession(input: {
    key: string;
    trackId: string;
    parameterId: string;
    beat: number;
    tempo: number;
    mode: NonNullable<RecordingSession['passMode']>;
    producer: RecordingProducer | undefined;
}): RecordingSession {
    const { key, trackId, parameterId, beat, tempo, mode, producer } = input;
    const existing = activeRecording.get(key);
    if (existing) {
        if (existing.passMode !== mode) {
            existing.passMode = undefined;
        }
        return existing;
    }
    const session: RecordingSession = { parameterId, trackId, startBeat: beat, lastValue: null, tempoAtStart: tempo, passMode: mode };
    if (producer) {
        session.lanePin = producer.lanePin;
    }
    activeRecording.set(key, session);
    pendingPoints.set(key, []);
    pendingOwners.set(key, []);
    return session;
}

function captureGestureBaseline(session: RecordingSession, mode: string): void {
    if (mode !== 'touch' || session.touchGesture === true) {
        return;
    }

    const laneId = findRecordingLaneId(session);
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === laneId);
    if (lane) {
        session.gestureBaseline = structuredClone(lane.points);
        session.gestureLaneSnapshot = {
            points: structuredClone(lane.points),
            origins: lane.points.map((_, index) => ({ kind: 'baseline' as const, baselineSlot: index })),
        };
    } else {
        session.gestureBaseline = undefined;
        session.gestureLaneSnapshot = undefined;
    }
    session.touchGesture = true;
}

function endedPassBoundary(
    session: RecordingSession,
    beat: number,
    nativeLoopWraps: number | undefined
): number | undefined {
    const previousRawBeat = session.lastRawBeat;
    if (previousRawBeat === undefined || previousRawBeat === null) {
        return undefined;
    }
    if (beat < previousRawBeat) {
        return previousRawBeat;
    }
    const previousNativeLoopWraps = session.lastNativeLoopWraps;
    if (
        nativeLoopWraps !== undefined &&
        previousNativeLoopWraps !== undefined &&
        nativeLoopWraps > previousNativeLoopWraps
    ) {
        return previousRawBeat;
    }
    return undefined;
}

function positionRecordingSample(input: {
    key: string;
    session: RecordingSession;
    trackId: string;
    mode: NonNullable<RecordingSession['passMode']>;
    beat: number;
    tempoAtSample: number;
    nativeLoopWraps: number | undefined;
}): number | null {
    const { key, session, trackId, mode, beat, tempoAtSample, nativeLoopWraps } = input;
    // Capture tempo once, at the session's first value. Reusing it for the rest
    // of the session keeps a mid-session tempo change from re-timing beats that
    // were already recorded under the original tempo.
    if (session.tempoAtStart === null || session.tempoAtStart === undefined) {
        session.tempoAtStart = tempoAtSample;
    }
    const tempo = session.tempoAtStart;

    const compensatedBeat = latencyCompensatedBeat(beat, trackId, tempo);

    // A loop wrap flushes this gesture's earlier lap into the lane, so the
    // return must sample the curve the gesture began from.
    captureGestureBaseline(session, mode);

    // A loop wrap ends the pass. Every pass used to accumulate into one buffer,
    // which made it non-monotonic in beat the moment the playhead jumped back:
    // the RDP then ran over a polyline that doubles back on itself, and the
    // overwrite clear ran once at stop across the union of every pass. Two laps
    // that happened to sample the same beat grid still merged correctly, so the
    // damage looked intermittent — off-grid, lap one's points survived
    // interleaved with lap two's. Live, Logic, Pro Tools and REAPER all replace
    // the previous pass on lap two; committing here does the same. The ended
    // pass's boundary is its own last known raw beat — the best position this
    // gesture-driven detection can name, and equal to the last gesture, so the
    // boundary hold collapses to what the clear already covered.
    const boundary = endedPassBoundary(session, beat, nativeLoopWraps);
    if (boundary !== undefined) {
        commitRecordedPass(key, mode === 'write' || mode === 'latch' ? mode : 'touch', boundary);
        if (mode === 'write' && session.parameterId === 'gain' && isGainWriteCaptureHeld(trackId)) {
            return null;
        }
        session.startBeat = compensatedBeat;
        session.passMode = mode;
        // The ended pass owned the writing span; the next gesture re-seeds it.
        session.passWriteStartBeat = null;
    }
    session.lastRawBeat = beat;
    session.lastNativeLoopWraps = nativeLoopWraps;

    // The session may have been seeded above with the raw `beat`; the
    // latency-compensated beat is the real start, so anchor it on first value.
    if (session.startBeat > compensatedBeat) {
        session.startBeat = compensatedBeat;
    }

    // Where this writing span began — latch's overwrite starts at its first
    // gesture, and the buffer cannot answer that once a touch release has
    // flushed it empty mid-span.
    if (session.passWriteStartBeat === null || session.passWriteStartBeat === undefined) {
        session.passWriteStartBeat = compensatedBeat;
    }

    return compensatedBeat;
}

export function recordAutomationSample(input: RecordingSample): void {
    const { trackId, parameterId, value, beat, recordingOwner, nativeLoopWraps, producer } = input;
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    if (!track || !RECORDING_MODES.has(track.automationMode)) {
        return;
    }
    if (track.automationMode === 'write' && parameterId === 'gain' && isGainWriteCaptureHeld(trackId)) {
        return;
    }

    const transport = transportStore.value;
    if (!transport) {
        // The transport store has not hydrated yet — its tempo is unknown.
        // Recording now would convert beats with a guessed 120 BPM and land the
        // points at the wrong time silently. Skip and surface why instead.
        logger.warn(
            `recordAutomationValue: transport not hydrated — dropping automation value for ${trackId}/${parameterId} (beat ${beat})`
        );
        return;
    }

    const key = recordingKey(trackId, parameterId, producer);
    if (key === null) {
        return;
    }
    const identity = track.automationMode === 'write' && parameterId === 'gain' && producer === undefined
        ? captureGainWriteIdentity(trackId) : undefined;
    const previous = activeRecording.get(key);
    if (track.automationMode === 'write' && parameterId === 'gain' && producer === undefined &&
        previous?.passMode === 'write' && previous.gainWriteIdentity !== undefined &&
        !valuesEqual(previous.gainWriteIdentity, identity)) {
        commitRecordedPass(key, 'write', previous.lastRawBeat ?? null);
        retireRecordingSession(key);
        if (identity === undefined) {
            return;
        }
    }
    const session = recordingSession({ key, trackId, parameterId, beat, tempo: transport.tempo, mode: track.automationMode, producer });
    if (session.gainWriteIdentity === undefined && identity !== undefined) {
        session.gainWriteIdentity = identity;
    }

    const compensatedBeat = positionRecordingSample({
        key,
        session,
        trackId,
        mode: track.automationMode,
        beat,
        tempoAtSample: transport.tempo,
        nativeLoopWraps,
    });
    if (compensatedBeat === null) {
        return;
    }

    const point: AutomationPoint = { beat: compensatedBeat, value, curve: 'linear', tension: 0 };

    // The session-creation branch above always calls `pendingPoints.set(key, [])`
    // so the entry exists here — push in place rather than allocating a
    // throwaway `[]` and re-setting (§106.2). Buffer only: write-mode lane
    // clearing happens ONCE at flush (stopAutomationRecording), not per value
    // — the old per-value clearPointsInRange ran a full lane re-map at ~100Hz.
    const points = pendingPoints.get(key);
    points?.push(point);
    // Ledger entry index-for-index with the point, so a later discard can
    // remove only this producer's samples (undefined is its own class:
    // ownerless samples are removed only by an ownerless discarding authority).
    pendingOwners.get(key)?.push(recordingOwner);
    session.lastValue = value;
    // Every admitted producer supersedes the previous release authority, including
    // ownerless MIDI writes. A nonrecording runtime write never reaches this door.
    session.recordingOwner = recordingOwner;

    if (track.automationMode === 'touch' || track.automationMode === 'latch') {
        touchActive.add(key);
    }
}
