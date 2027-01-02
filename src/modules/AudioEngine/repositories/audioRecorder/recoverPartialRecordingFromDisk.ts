import { logger } from '#/infra/logger/appLogger';

import { readRecordingPublication } from '../../models/RecordingRingProtocol';

import { cleanupNodesForRecordingSession } from './cleanupNodesForRecordingSession';
import { createPartialTempFileFinalizer } from './createPartialTempFileFinalizer';
import { readPartialRecordingPcm } from './readPartialRecordingPcm';
import { activeSessions, recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';
import { resolvePartialPrefixFrames } from './resolvePartialPrefixFrames';
import { settleRecordingSession } from './settleRecordingSession';
import { terminateRecordingWorker } from './terminateRecordingWorker';

function hasNoCapturedSamplesForRecovery(
    session: RecordingSession,
    publication: ReturnType<typeof readRecordingPublication>,
    prefixFrames: number | undefined
): boolean {
    const { tempFile } = session;
    if (session.status === 'starting' || tempFile === null || recordingTempFilesBeingRead.has(tempFile)) {
        return true;
    }
    if (prefixFrames === 0) {
        return true;
    }
    return publication.status === 'stable' && publication.sampleCount === 0 && session.producerStopFrameCount === null;
}

export function recoverPartialRecordingFromDisk(
    session: RecordingSession,
    control: Int32Array,
    ctx: AudioContext,
    reason: 'worker-crash' | 'flush-timeout'
): void {
    const { trackId } = session;
    function ownsSession(): boolean {
        return activeSessions.get(trackId) === session && session.onTerminal !== null;
    }
    if (!ownsSession() || session.settlingPartial) {
        return;
    }

    const publication = readRecordingPublication(control);
    if (publication.status === 'protocol-error') {
        settleRecordingSession(session, { kind: 'failed', reason });
        return;
    }
    const sampleZeroContextFrame = publication.status === 'stable' ? publication.sampleZeroContextFrame : null;
    const prefixFrames = resolvePartialPrefixFrames(session, sampleZeroContextFrame);
    if (hasNoCapturedSamplesForRecovery(session, publication, prefixFrames)) {
        settleRecordingSession(session, { kind: 'failed', reason });
        return;
    }

    session.settlingPartial = true;
    terminateRecordingWorker(session);
    cleanupNodesForRecordingSession(session);

    void readPartialRecordingPcm(
        session,
        {
            sampleRate: session.captureSampleRate,
            channelCount: session.channelCount,
            expectedFrameCount: session.producerStopFrameCount ?? undefined,
            prefixFrames,
            headerPatched: false,
        },
        ctx,
        ownsSession
    )
        .then((decoded) => {
            if (!ownsSession()) {
                return undefined;
            }
            if (decoded && decoded.frameCount > 0) {
                const finalizeTempFile = createPartialTempFileFinalizer(session);
                settleRecordingSession(session, {
                    kind: 'partial',
                    buffer: decoded.buffer,
                    sampleZeroContextFrame,
                    sampleRate: session.captureSampleRate,
                    frameCount: decoded.frameCount,
                    reason,
                    finalizeTempFile,
                });
                return undefined;
            }
            settleRecordingSession(session, { kind: 'failed', reason });
            return undefined;
        })
        .catch((error: unknown) => {
            if (ownsSession()) {
                logger.debug(`Partial recording recovery failed on track ${trackId} (${reason})`, error);
                settleRecordingSession(session, { kind: 'failed', reason });
            }
        });
}
