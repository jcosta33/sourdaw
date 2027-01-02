import { type logger } from '#/infra/logger/appLogger';

import { readRecordingPublication } from '../../models/RecordingRingProtocol';
import { audioRecordingStore } from '../../stores/audioRecordingStore';

import { cleanupRecordingNode } from './cleanupRecordingNode';
import {
    activeSessions,
    preparedSessions,
    recordingLifecycleState,
    type PreparedRecordingSession,
    type RecordingSession,
    type RecordingTerminalCallback,
} from './recordingSession';
import { retirePreparedRecordingSession } from './retirePreparedRecordingSession';
import { wireRecordingSessionHandlers, type RecordingCaptureClockObserver } from './wireRecordingSessionHandlers';
import { writeRecordingTakeMetadata } from './writeRecordingTakeMetadata';

type PromotePreparedInput = {
    candidatePrepared: PreparedRecordingSession;
    trackId: string;
    startGeneration: number;
    onTerminal: RecordingTerminalCallback;
    onCaptureClock?: RecordingCaptureClockObserver;
    ctx: AudioContext;
    hasBrowserStopClock?: () => boolean;
    log: typeof logger;
};

function writePreparedRecoveryMetadata(input: {
    candidatePrepared: PreparedRecordingSession;
    trackId: string;
    tempFile: string;
    recoveryMetadata: NonNullable<RecordingCaptureClockObserver['recoveryMetadata']>;
    log: typeof logger;
}): void {
    const { candidatePrepared, trackId, tempFile, recoveryMetadata, log } = input;
    const { takeId } = candidatePrepared;
    if (!takeId) {
        return;
    }
    void writeRecordingTakeMetadata({
        version: 1,
        takeId,
        tempFile,
        projectId: recoveryMetadata.projectId,
        trackId,
        trackName: recoveryMetadata.trackName,
        startBeat: recoveryMetadata.startBeat,
        sampleRate: candidatePrepared.captureSampleRate,
        channelCount: candidatePrepared.channelCount,
        latencySeconds: recoveryMetadata.latencySeconds,
        startedAtMs: recoveryMetadata.startedAtMs ?? Date.now(),
        source: 'arrangement',
    }).catch((metaError: unknown) => {
        log.debug(`Failed to write recovery metadata for prepared take ${takeId}`, metaError);
    });
}

function dispatchPreparedActivationStart(input: {
    candidatePrepared: PreparedRecordingSession;
    recordingNode: AudioWorkletNode;
    recordingWorker: Worker;
    control: Int32Array;
    wasArmed: boolean;
    onCaptureClock?: RecordingCaptureClockObserver;
}): void {
    const { candidatePrepared, recordingNode, recordingWorker, control, wasArmed, onCaptureClock } = input;
    const startFrame = onCaptureClock?.startFrame;
    let startMsg: { type: 'start'; startFrame?: number; allowLateStart?: true } = { type: 'start' };
    if (startFrame !== undefined) {
        startMsg = { type: 'start', startFrame, allowLateStart: onCaptureClock?.allowLateStart ?? true };
    }
    if (!wasArmed) {
        recordingNode.port.postMessage(startMsg);
        recordingWorker.postMessage({ type: 'start' });
        return;
    }
    if (startFrame === undefined || startFrame !== candidatePrepared.armedStartFrame) {
        const publication = readRecordingPublication(control);
        if (publication.status === 'stable' && publication.sampleCount === 0) {
            recordingNode.port.postMessage(startMsg);
        }
    }
}

function createSessionFromPrepared(
    input: PromotePreparedInput,
    initialStatus: 'starting' | 'recording'
): {
    session: RecordingSession;
    recordingNode: AudioWorkletNode;
    recordingWorker: Worker;
    control: Int32Array;
    tempFile: string;
} {
    const { candidatePrepared, trackId, onTerminal, ctx, hasBrowserStopClock } = input;
    const { recordingNode, recordingWorker, control, tempFile } = candidatePrepared;
    if (!recordingNode || !recordingWorker || !control || !tempFile) {
        throw new Error(`Prepared recording session for track ${trackId} is incomplete`);
    }
    const session: RecordingSession = {
        trackId,
        mediaStream: candidatePrepared.mediaStream,
        sourceNode: candidatePrepared.sourceNode,
        recordingNode,
        recordingWorker,
        captureSampleRate: candidatePrepared.captureSampleRate,
        channelCount: candidatePrepared.channelCount,
        status: initialStatus,
        onTerminal,
        stopFlushTimer: null,
        producerStopFrameCount: null,
        tempFile,
        releaseTakeLock: candidatePrepared.releaseTakeLock,
    };
    if (hasBrowserStopClock) {
        session.manualStop = { context: ctx, hasBrowserClock: hasBrowserStopClock };
    }
    return { session, recordingNode, recordingWorker, control, tempFile };
}

function activatePreparedRecordingSession(input: PromotePreparedInput): RecordingSession {
    const { candidatePrepared, trackId, onCaptureClock, ctx, log } = input;
    const workerAlreadyReady = candidatePrepared.workerReady;
    const wasArmed = candidatePrepared.status === 'armed';
    const initialStatus = workerAlreadyReady ? 'recording' : 'starting';
    const { session, recordingNode, recordingWorker, control, tempFile } = createSessionFromPrepared(
        input,
        initialStatus
    );
    if (!workerAlreadyReady) {
        candidatePrepared.handedOff = true;
        const resolveReady = candidatePrepared.resolveReady;
        candidatePrepared.resolveReady = undefined;
        resolveReady?.(candidatePrepared);
    }

    activeSessions.set(trackId, session);
    wireRecordingSessionHandlers({
        trackId,
        session,
        readyRecordingNode: recordingNode,
        readyRecordingWorker: recordingWorker,
        control,
        ctx,
        onCaptureClock,
        log,
    });

    if (workerAlreadyReady) {
        dispatchPreparedActivationStart({
            candidatePrepared,
            recordingNode,
            recordingWorker,
            control,
            wasArmed,
            onCaptureClock,
        });
        const currentAudioRecording = audioRecordingStore.value;
        if (currentAudioRecording) {
            audioRecordingStore.set({ ...currentAudioRecording, isRecording: true });
        }
    }

    if (onCaptureClock?.recoveryMetadata) {
        writePreparedRecoveryMetadata({
            candidatePrepared,
            trackId,
            tempFile,
            recoveryMetadata: onCaptureClock.recoveryMetadata,
            log,
        });
    }
    return session;
}

function validateReadyPreparedSession(
    input: PromotePreparedInput,
    readyPrepared: PreparedRecordingSession | null
): boolean {
    const { candidatePrepared, trackId, startGeneration } = input;
    if (candidatePrepared.status === 'failed') {
        throw candidatePrepared.error ?? new Error(`Prepared recording failed on track ${trackId}`);
    }
    if (
        candidatePrepared.status === 'cancelled' ||
        !readyPrepared ||
        startGeneration !== recordingLifecycleState.startGeneration ||
        activeSessions.has(trackId)
    ) {
        retirePreparedRecordingSession(candidatePrepared);
        return false;
    }
    return true;
}

export async function promotePreparedRecordingSession(input: PromotePreparedInput): Promise<boolean> {
    const { candidatePrepared, trackId, startGeneration, onCaptureClock } = input;
    candidatePrepared.claimed = true;
    candidatePrepared.claimedStartGeneration = startGeneration;
    preparedSessions.delete(trackId);
    let registeredSession: RecordingSession | null = null;
    try {
        let readyPrepared: PreparedRecordingSession | null = candidatePrepared;
        if (candidatePrepared.status === 'preparing') {
            if (onCaptureClock?.startFrame !== undefined) {
                candidatePrepared.armedStartFrame = onCaptureClock.startFrame;
            }
            readyPrepared = await candidatePrepared.graphReadyPromise;
        }
        if (!validateReadyPreparedSession(input, readyPrepared)) {
            return false;
        }
        registeredSession = activatePreparedRecordingSession(input);
        return true;
    } catch (error) {
        if (registeredSession !== null && activeSessions.get(trackId) === registeredSession) {
            registeredSession.onTerminal = null;
            cleanupRecordingNode({ expectedSession: registeredSession, trackId });
        } else {
            retirePreparedRecordingSession(candidatePrepared);
        }
        throw new Error(`Failed to start recording on track ${trackId}`, { cause: error });
    }
}
