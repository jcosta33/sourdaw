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
import {
    wireRecordingSessionHandlers,
    type RecordingCaptureClockObserver,
} from './wireRecordingSessionHandlers';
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

export async function promotePreparedRecordingSession(input: PromotePreparedInput): Promise<boolean> {
    const { candidatePrepared, trackId, startGeneration, onTerminal, onCaptureClock, ctx, hasBrowserStopClock, log } =
        input;
    candidatePrepared.claimed = true;
    preparedSessions.delete(trackId);
    let registeredSession: RecordingSession | null = null;
    try {
        if (candidatePrepared.status === 'preparing') {
            if (onCaptureClock?.startFrame !== undefined) {
                candidatePrepared.armedStartFrame = onCaptureClock.startFrame;
            }
            const readyPrepared = await candidatePrepared.readyPromise;
            if (
                !readyPrepared ||
                startGeneration !== recordingLifecycleState.startGeneration ||
                activeSessions.has(trackId)
            ) {
                retirePreparedRecordingSession(candidatePrepared);
                return false;
            }
        } else if (startGeneration !== recordingLifecycleState.startGeneration || activeSessions.has(trackId)) {
            retirePreparedRecordingSession(candidatePrepared);
            return false;
        }

        const { recordingNode, recordingWorker, control, tempFile } = candidatePrepared;
        if (!recordingNode || !recordingWorker || !control || !tempFile) {
            throw new Error(`Prepared recording session for track ${trackId} is incomplete`);
        }
        const wasArmed = candidatePrepared.status === 'armed';
        const session: RecordingSession = {
            trackId,
            mediaStream: candidatePrepared.mediaStream,
            sourceNode: candidatePrepared.sourceNode,
            recordingNode,
            recordingWorker,
            captureSampleRate: candidatePrepared.captureSampleRate,
            channelCount: candidatePrepared.channelCount,
            status: 'recording',
            onTerminal,
            stopFlushTimer: null,
            producerStopFrameCount: null,
            tempFile,
            releaseTakeLock: candidatePrepared.releaseTakeLock,
        };
        if (hasBrowserStopClock) {
            session.manualStop = { context: ctx, hasBrowserClock: hasBrowserStopClock };
        }
        registeredSession = session;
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

        const startFrame = onCaptureClock?.startFrame;
        const startMsg =
            startFrame !== undefined
                ? { type: 'start', startFrame, allowLateStart: onCaptureClock?.allowLateStart ?? true }
                : { type: 'start' };
        if (!wasArmed) {
            recordingNode.port.postMessage(startMsg);
            recordingWorker.postMessage({ type: 'start' });
        } else if (startFrame !== undefined && startFrame !== candidatePrepared.armedStartFrame) {
            const publication = readRecordingPublication(control);
            if (publication.status === 'stable' && publication.sampleCount === 0) {
                recordingNode.port.postMessage(startMsg);
            }
        }
        audioRecordingStore.set({ ...audioRecordingStore.value!, isRecording: true });

        const recoveryMetadata = onCaptureClock?.recoveryMetadata;
        if (recoveryMetadata && candidatePrepared.takeId) {
            void writeRecordingTakeMetadata({
                version: 1,
                takeId: candidatePrepared.takeId,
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
                log.debug(`Failed to write recovery metadata for prepared take ${candidatePrepared.takeId}`, metaError);
            });
        }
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
