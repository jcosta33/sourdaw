import { type logger } from '#/infra/logger/appLogger';

import { isRecordingSampleCount } from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES } from '../../models/RecordingWavLimits';

import { clearRecordingStopFlushTimer } from './clearRecordingStopFlushTimer';
import { readRecordingPcm } from './readRecordingPcm';
import { activeSessions, recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';
import { settleRecordingSession } from './settleRecordingSession';

export type FinalizedRecordingReceipt = {
    frameCount?: unknown;
    channelCount?: unknown;
    sampleZeroContextFrame?: unknown;
    sampleRate?: unknown;
};

type FinalizedRecording = {
    frameCount: number;
    channelCount: 1 | 2;
    sampleZeroContextFrame: number;
    sampleRate: number;
};

function isFinalizedRecording(
    receipt: FinalizedRecordingReceipt,
    session: RecordingSession
): receipt is FinalizedRecording {
    const { frameCount, channelCount, sampleZeroContextFrame, sampleRate } = receipt;
    return (
        typeof frameCount === 'number' &&
        frameCount === session.producerStopFrameCount &&
        (channelCount === 1 || channelCount === 2) &&
        channelCount === session.channelCount &&
        frameCount * session.channelCount <= MAX_MONO_FLOAT32_RIFF_SAMPLES &&
        typeof sampleZeroContextFrame === 'number' &&
        isRecordingSampleCount(sampleZeroContextFrame) &&
        Number.isInteger(sampleRate) &&
        sampleRate === session.captureSampleRate &&
        session.captureSampleRate > 0
    );
}

type DeliverValidatedInput = {
    session: RecordingSession;
    receipt: FinalizedRecording;
    prefix: NonNullable<RecordingSession['manualStop']>['prefix'];
    ctx: AudioContext;
    ownsSession: () => boolean;
    log: typeof logger;
};

async function deliverValidatedRecording(input: DeliverValidatedInput): Promise<void> {
    const { session, receipt, prefix, ctx, ownsSession, log } = input;
    const { trackId } = session;
    try {
        const buffer = await readRecordingPcm(
            session,
            { ...receipt, prefixFrames: prefix?.frameCount },
            ctx,
            ownsSession
        );
        if (!ownsSession()) {
            return;
        }
        if (buffer) {
            const { sampleZeroContextFrame, sampleRate } = receipt;
            settleRecordingSession(session, { kind: 'completed', buffer, sampleZeroContextFrame, sampleRate });
        } else if (prefix?.frameCount === 0) {
            settleRecordingSession(session, { kind: 'failed', reason: 'empty-wav' });
        }
    } catch (error) {
        if (ownsSession()) {
            log.error(new Error(`Failed to read recorded PCM for track ${trackId}`, { cause: error }));
            settleRecordingSession(session, { kind: 'failed', reason: 'pcm-read-failed' });
        }
    }
}

export async function deliverFinalizedRecording(
    session: RecordingSession,
    receipt: FinalizedRecordingReceipt,
    ctx: AudioContext,
    log: typeof logger
): Promise<void> {
    const { trackId, tempFile, producerStopFrameCount } = session;
    function ownsSession(): boolean {
        return activeSessions.get(trackId) === session && session.status === 'stopping' && session.onTerminal !== null;
    }
    if (
        !ownsSession() ||
        producerStopFrameCount === null ||
        tempFile === null ||
        recordingTempFilesBeingRead.has(tempFile)
    ) {
        return;
    }

    clearRecordingStopFlushTimer(session);
    if (receipt.frameCount === 0 && producerStopFrameCount === 0) {
        settleRecordingSession(session, { kind: 'failed', reason: 'empty-wav' });
        return;
    }
    const prefix = session.manualStop?.prefix;
    if (
        !isFinalizedRecording(receipt, session) ||
        (prefix && receipt.sampleZeroContextFrame !== prefix.sampleZeroContextFrame)
    ) {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }

    await deliverValidatedRecording({ session, receipt, prefix, ctx, ownsSession, log });
}
