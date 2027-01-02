import { logger } from '#/infra/logger/appLogger';

import { isRecordingSampleCount, readRecordingPublication } from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES } from '../../models/RecordingWavLimits';

import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { createPartialTempFileFinalizer } from './createPartialTempFileFinalizer';
import { readPartialRecordingPcm } from './readPartialRecordingPcm';
import { activeSessions, type RecordingPartialReason, type RecordingSession } from './recordingSession';
import { resolvePartialPrefixFrames } from './resolvePartialPrefixFrames';
import { settleRecordingSession } from './settleRecordingSession';
import { terminateRecordingWorker } from './terminateRecordingWorker';

type PartialRecordingReceipt = {
    frameCount?: unknown;
    channelCount?: unknown;
    sampleZeroContextFrame?: unknown;
    sampleRate?: unknown;
    reason?: unknown;
    message?: unknown;
    headerPatched?: unknown;
};

type ValidatedPartialReceipt = {
    frameCount: number;
    sampleZeroContextFrame: number;
    sampleRate: number;
    reason: RecordingPartialReason;
    detail?: string;
    headerPatched: boolean;
};

function isWorkerPartialReason(reason: unknown): reason is 'storage-write-failed' | 'ring-overrun' | 'worker-error' {
    return reason === 'storage-write-failed' || reason === 'ring-overrun' || reason === 'worker-error';
}

function isPositivePartialFrameCount(value: unknown, channelCount: 1 | 2): value is number {
    return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value * channelCount <= MAX_MONO_FLOAT32_RIFF_SAMPLES
    );
}

function hasValidPartialAudioFormat(
    channelCount: unknown,
    sampleRate: unknown,
    session: RecordingSession
): sampleRate is number {
    return (
        channelCount === session.channelCount &&
        typeof sampleRate === 'number' &&
        Number.isInteger(sampleRate) &&
        sampleRate === session.captureSampleRate &&
        session.captureSampleRate > 0
    );
}

function validatePartialReceipt(
    receipt: PartialRecordingReceipt,
    session: RecordingSession
): ValidatedPartialReceipt | null {
    const { frameCount, channelCount, sampleZeroContextFrame, sampleRate, reason, message, headerPatched } = receipt;
    if (
        !hasValidPartialAudioFormat(channelCount, sampleRate, session) ||
        !isPositivePartialFrameCount(frameCount, session.channelCount)
    ) {
        return null;
    }
    if (
        typeof sampleZeroContextFrame !== 'number' ||
        !isRecordingSampleCount(sampleZeroContextFrame) ||
        !isWorkerPartialReason(reason)
    ) {
        return null;
    }
    return {
        frameCount,
        sampleZeroContextFrame,
        sampleRate,
        reason,
        detail: typeof message === 'string' ? message : undefined,
        headerPatched: headerPatched === true,
    };
}

async function decodeAndSettlePartialFromWorker(
    session: RecordingSession,
    { receipt, prefixFrames }: { receipt: ValidatedPartialReceipt; prefixFrames: number | undefined },
    ctx: AudioContext,
    ownsSession: () => boolean
): Promise<void> {
    try {
        const decoded = await readPartialRecordingPcm(
            session,
            {
                sampleRate: receipt.sampleRate,
                channelCount: session.channelCount,
                expectedFrameCount: receipt.frameCount,
                prefixFrames,
                headerPatched: receipt.headerPatched,
            },
            ctx,
            ownsSession
        );
        if (!ownsSession()) {
            return;
        }
        if (decoded && decoded.frameCount > 0) {
            const finalizeTempFile = createPartialTempFileFinalizer(session);
            settleRecordingSession(session, {
                kind: 'partial',
                buffer: decoded.buffer,
                sampleZeroContextFrame: receipt.sampleZeroContextFrame,
                sampleRate: receipt.sampleRate,
                frameCount: decoded.frameCount,
                reason: receipt.reason,
                detail: receipt.detail,
                finalizeTempFile,
            });
            return;
        }
        settleRecordingSession(session, {
            kind: 'failed',
            reason: receipt.reason === 'worker-error' ? 'worker-error' : 'pcm-read-failed',
        });
    } catch (error) {
        if (ownsSession()) {
            logger.error(
                new Error(`Failed to read partial recorded PCM for track ${session.trackId}`, { cause: error })
            );
            settleRecordingSession(session, { kind: 'failed', reason: 'pcm-read-failed' });
        }
    }
}

export async function readAndDeliverPartialFromWorker(
    session: RecordingSession,
    { rawReceipt, control }: { rawReceipt: PartialRecordingReceipt; control: Int32Array },
    ctx: AudioContext
): Promise<void> {
    const { trackId } = session;
    function ownsSession(): boolean {
        return activeSessions.get(trackId) === session && session.onTerminal !== null;
    }
    if (!ownsSession() || session.settlingPartial) {
        return;
    }
    session.settlingPartial = true;
    terminateRecordingWorker(session);
    cleanupNodesForRecordingSession(session);
    if (readRecordingPublication(control).status === 'protocol-error') {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }

    const receipt = validatePartialReceipt(rawReceipt, session);
    const prefix = session.manualStop?.prefix;
    if (!receipt || (prefix && receipt.sampleZeroContextFrame !== prefix.sampleZeroContextFrame)) {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }
    const prefixFrames = resolvePartialPrefixFrames(session, receipt.sampleZeroContextFrame);
    if (prefixFrames === 0) {
        settleRecordingSession(session, { kind: 'failed', reason: 'empty-wav' });
        return;
    }
    await decodeAndSettlePartialFromWorker(session, { receipt, prefixFrames }, ctx, ownsSession);
}
