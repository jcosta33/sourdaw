import { logger } from '#/infra/logger/appLogger';

import { isRecordingSampleCount, readRecordingPublication } from '../../models/RecordingRingProtocol';

import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { settleRecordingSession } from './settleRecordingSession';

import type { RecordingSession } from './recordingSession';

type RecordingProducerStoppedMessage = {
    type?: string;
    publishedSampleCount?: number;
    prefixEndFrame?: unknown;
    prefixFrameCount?: unknown;
    sampleZeroContextFrame?: unknown;
};

function recordStopPrefix(
    manualStop: NonNullable<RecordingSession['manualStop']>,
    msg: { prefixEndFrame?: unknown; prefixFrameCount?: unknown; sampleZeroContextFrame?: unknown },
    publication: ReturnType<typeof readRecordingPublication>,
    publishedSampleCount: number,
    publishedFrameCount: number
): boolean {
    const { prefixEndFrame, prefixFrameCount, sampleZeroContextFrame } = msg;
    const requestedFrame = manualStop.requestedFrame;
    if (
        requestedFrame === undefined ||
        publication.status !== 'stable' ||
        publication.sampleCount !== publishedSampleCount ||
        prefixEndFrame !== requestedFrame ||
        typeof prefixFrameCount !== 'number' ||
        !isRecordingSampleCount(prefixFrameCount) ||
        prefixFrameCount > publishedFrameCount ||
        sampleZeroContextFrame !== publication.sampleZeroContextFrame ||
        prefixFrameCount > Math.max(0, requestedFrame - (publication.sampleZeroContextFrame ?? requestedFrame))
    ) {
        return false;
    }
    manualStop.prefix = { frameCount: prefixFrameCount, sampleZeroContextFrame: publication.sampleZeroContextFrame };
    return true;
}

export function handleRecordingProducerStoppedMessage({
    session,
    msg,
    control,
    readyRecordingWorker,
}: {
    session: RecordingSession;
    msg: RecordingProducerStoppedMessage;
    control: Int32Array;
    readyRecordingWorker: Worker;
}): void {
    const { publishedSampleCount } = msg;
    if (
        typeof publishedSampleCount !== 'number' ||
        !isRecordingSampleCount(publishedSampleCount) ||
        publishedSampleCount % session.channelCount !== 0
    ) {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }
    const publishedFrameCount = publishedSampleCount / session.channelCount;
    const publication = readRecordingPublication(control);
    if (publication.status === 'protocol-error') {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }
    const manualStop = session.manualStop;
    if (
        manualStop?.requestedFrame !== undefined &&
        !recordStopPrefix(manualStop, msg, publication, publishedSampleCount, publishedFrameCount)
    ) {
        settleRecordingSession(session, { kind: 'failed', reason: 'invalid-capture-metadata' });
        return;
    }
    session.producerStopFrameCount = publishedFrameCount;
    if (publication.status === 'stable' && publication.correctedQuanta > 0) {
        logger.info(
            `Recording on track ${session.trackId} dated ${publication.correctedQuanta} render quanta past a stale worklet currentFrame`
        );
    }
    readyRecordingWorker.postMessage({ type: 'stop', expectedFinalSampleCount: publishedSampleCount });
    cleanupNodesForRecordingSession(session);
}
