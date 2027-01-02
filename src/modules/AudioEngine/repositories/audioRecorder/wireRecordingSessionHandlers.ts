import { type logger } from '#/infra/logger/appLogger';

import { type RecordingStartRecoveryMetadata } from '../../models/RecordingRecovery';
import { readRecordingPublication } from '../../models/RecordingRingProtocol';
import { audioRecordingStore } from '../../stores/audioRecordingStore';

import { deliverFinalizedRecording, type FinalizedRecordingReceipt } from './deliverFinalizedRecording';
import { handleRecordingProducerStoppedMessage } from './handleRecordingProducerStoppedMessage';
import { readAndDeliverPartialFromWorker } from './readAndDeliverPartialFromWorker';
import { activeSessions, type RecordingSession } from './recordingSession';
import { recoverPartialRecordingFromDisk } from './recoverPartialRecordingFromDisk';
import { settleRecordingSession } from './settleRecordingSession';

export type RecordingCaptureClockObserver = ((
    readStart: () =>
        | { status: 'pending' | 'retry' | 'unavailable' }
        | { status: 'captured'; contextSeconds: number; capturedThroughContextSeconds: number }
) => void) & {
    readonly hasBrowserStopClock?: () => boolean;
    readonly recoveryMetadata?: RecordingStartRecoveryMetadata;
    readonly startFrame?: number;
    readonly allowLateStart?: true;
};

type WireSessionInput = {
    trackId: string;
    session: RecordingSession;
    readyRecordingNode: AudioWorkletNode;
    readyRecordingWorker: Worker;
    control: Int32Array;
    ctx: AudioContext;
    onCaptureClock?: RecordingCaptureClockObserver;
    log: typeof logger;
};

export function wireRecordingSessionHandlers(input: WireSessionInput): void {
    const { trackId, session, readyRecordingNode, readyRecordingWorker, control, ctx, onCaptureClock, log } = input;

    onCaptureClock?.(() => {
        if (activeSessions.get(trackId) !== session) {
            return { status: 'unavailable' };
        }
        const publication = readRecordingPublication(control);
        if (publication.status === 'retry') {
            return { status: 'retry' };
        }
        if (publication.status !== 'stable') {
            return { status: 'unavailable' };
        }
        if (publication.sampleZeroContextFrame === null) {
            return { status: 'pending' };
        }
        if (publication.sampleCount % session.channelCount !== 0) {
            return { status: 'unavailable' };
        }
        return {
            status: 'captured',
            contextSeconds: publication.sampleZeroContextFrame / session.captureSampleRate,
            capturedThroughContextSeconds:
                (publication.sampleZeroContextFrame + publication.sampleCount / session.channelCount) /
                session.captureSampleRate,
        };
    });

    readyRecordingNode.port.onmessage = ({ data }: MessageEvent): void => {
        const msg = data as Parameters<typeof handleRecordingProducerStoppedMessage>[0]['msg'];
        if (
            msg.type !== 'stopped' ||
            activeSessions.get(trackId) !== session ||
            session.status !== 'stopping' ||
            session.producerStopFrameCount !== null
        ) {
            return;
        }
        handleRecordingProducerStoppedMessage({ session, msg, control, readyRecordingWorker });
    };

    readyRecordingWorker.onmessage = ({ data }: MessageEvent): void => {
        const msg = data as
            | { type: 'ready' }
            | ({ type: 'finalized' } & FinalizedRecordingReceipt)
            | ({ type: 'partial' } & Parameters<typeof readAndDeliverPartialFromWorker>[1]['rawReceipt'])
            | { type: 'error'; message: string };

        if (msg.type === 'ready') {
            if (activeSessions.get(trackId) !== session || session.status !== 'starting') {
                return;
            }
            session.status = 'recording';
            const startFrame = onCaptureClock?.startFrame;
            let startMsg: { type: 'start'; startFrame?: number; allowLateStart?: true } = { type: 'start' };
            if (startFrame !== undefined) {
                startMsg = { type: 'start', startFrame, allowLateStart: onCaptureClock?.allowLateStart ?? true };
            }
            readyRecordingNode.port.postMessage(startMsg);
            readyRecordingWorker.postMessage({ type: 'start' });
            const current = audioRecordingStore.value;
            if (current) {
                audioRecordingStore.set({ ...current, isRecording: true });
            }
        } else if (msg.type === 'finalized') {
            void deliverFinalizedRecording(session, msg, ctx, log);
        } else if (msg.type === 'partial') {
            void readAndDeliverPartialFromWorker(session, { rawReceipt: msg, control }, ctx);
        } else {
            log.error(new Error(`Recording worker error on track ${trackId}: ${msg.message}`));
            settleRecordingSession(session, { kind: 'failed', reason: 'worker-error' });
        }
    };

    readyRecordingWorker.onerror = (event): void => {
        log.error(new Error(`Recording worker crashed on track ${trackId}`, { cause: event }));
        recoverPartialRecordingFromDisk(session, control, ctx, 'worker-crash');
    };

    session.onFlushTimeout = () => {
        recoverPartialRecordingFromDisk(session, control, ctx, 'flush-timeout');
    };
}
