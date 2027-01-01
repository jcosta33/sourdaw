import { logger } from '#/infra/logger/appLogger';

import { isRecordingSampleCount, readRecordingPublication } from '../../models/RecordingRingProtocol';
import { MAX_MONO_FLOAT32_RIFF_SAMPLES } from '../../models/RecordingWavLimits';

import { createPartialTempFileFinalizer } from './createPartialTempFileFinalizer';
import { liveLoopRecordingTempFiles } from './loopRecordingTempFiles';
import { readPartialRecordingPcm } from './readPartialRecordingPcm';
import { recordingTempFilesBeingRead, type RecordingPartialReason, type RecordingSession } from './recordingSession';

type PartialLoopResources = Pick<RecordingSession, 'tempFile' | 'releaseTakeLock'> & {
    worker: Worker | null;
};

type PartialLoopTerminal = {
    kind: 'partial';
    buffer: AudioBuffer;
    sampleZeroContextFrame: number | null;
    sampleRate: number;
    frameCount: number;
    reason: RecordingPartialReason;
    detail: string;
    inputLatencySeconds: number | null;
    correctedQuanta: number;
    finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
};

type PartialWorkerReply = {
    type: 'partial';
    frameCount?: unknown;
    channelCount?: unknown;
    sampleZeroContextFrame?: unknown;
    sampleRate?: unknown;
    reason?: unknown;
    message?: unknown;
    headerPatched?: unknown;
};

type DeliverPartialLoopInput = {
    context: AudioContext;
    resources: PartialLoopResources;
    control: Int32Array;
    channelCount: 1 | 2;
    inputLatencySeconds: number | null;
    startFrame: number | undefined;
    endFrame: number | undefined;
    stoppedSampleCount: number | null;
    isStillActive: () => boolean;
    retireRuntime: () => void;
    settlePartial: (terminal: PartialLoopTerminal) => void;
    fail: (reason: string, cause?: unknown) => void;
    source:
        | { kind: 'worker'; reply: PartialWorkerReply }
        | { kind: 'crash' | 'flush-timeout'; fallbackMessage: string };
};

function isWorkerPartialReason(reason: unknown): reason is 'storage-write-failed' | 'ring-overrun' | 'worker-error' {
    return reason === 'storage-write-failed' || reason === 'ring-overrun' || reason === 'worker-error';
}

function isValidWorkerPartialFrameCount(value: unknown): value is number {
    return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= MAX_MONO_FLOAT32_RIFF_SAMPLES
    );
}

function hasValidWorkerReplyFormat(
    channelCount: unknown,
    sampleRate: unknown,
    expectedChannelCount: 1 | 2,
    expectedSampleRate: number
): sampleRate is number {
    return (
        channelCount === expectedChannelCount &&
        typeof sampleRate === 'number' &&
        Number.isInteger(sampleRate) &&
        sampleRate === expectedSampleRate &&
        expectedSampleRate > 0
    );
}

function validateWorkerReply(
    reply: PartialWorkerReply,
    expectedSampleRate: number,
    expectedChannelCount: 1 | 2
): {
    frameCount: number;
    sampleZeroContextFrame: number;
    sampleRate: number;
    reason: RecordingPartialReason;
    detail: string;
    headerPatched: boolean;
} | null {
    const { frameCount, channelCount, sampleZeroContextFrame, sampleRate, reason, message, headerPatched } = reply;
    if (
        !isValidWorkerPartialFrameCount(frameCount) ||
        !hasValidWorkerReplyFormat(channelCount, sampleRate, expectedChannelCount, expectedSampleRate)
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
        detail: typeof message === 'string' && message.length > 0 ? message : 'Recording stopped early.',
        headerPatched: headerPatched === true,
    };
}

function computePrefixFrames(
    startFrame: number | undefined,
    endFrame: number | undefined,
    sampleZeroContextFrame: number | null
): number | undefined {
    if (startFrame !== undefined && sampleZeroContextFrame !== null && sampleZeroContextFrame !== startFrame) {
        return 0;
    }
    if (endFrame === undefined || sampleZeroContextFrame === null) {
        return undefined;
    }
    return Math.max(0, endFrame - sampleZeroContextFrame);
}

async function readAndSettlePartialLoop(
    input: DeliverPartialLoopInput,
    params: {
        sampleZeroContextFrame: number | null;
        expectedFrameCount: number | undefined;
        prefixFrames: number | undefined;
        headerPatched: boolean;
        reason: RecordingPartialReason;
        detail: string;
        correctedQuanta: number;
    }
): Promise<void> {
    const { context, resources, channelCount, inputLatencySeconds, isStillActive, settlePartial, fail } = input;
    const decoded = await readPartialRecordingPcm(
        resources,
        {
            sampleRate: context.sampleRate,
            channelCount,
            expectedFrameCount: params.expectedFrameCount,
            prefixFrames: params.prefixFrames,
            headerPatched: params.headerPatched,
        },
        context,
        isStillActive
    );
    if (!isStillActive()) {
        return;
    }
    if (!decoded || decoded.frameCount <= 0) {
        fail(params.detail);
        return;
    }
    const finalizeTempFile = createPartialTempFileFinalizer(resources, (name) =>
        liveLoopRecordingTempFiles.delete(name)
    );
    settlePartial({
        kind: 'partial',
        buffer: decoded.buffer,
        sampleZeroContextFrame: params.sampleZeroContextFrame,
        sampleRate: context.sampleRate,
        frameCount: decoded.frameCount,
        reason: params.reason,
        detail: params.detail,
        inputLatencySeconds,
        correctedQuanta: params.correctedQuanta,
        finalizeTempFile,
    });
}

async function deliverWorkerPartialLoop(
    input: DeliverPartialLoopInput,
    reply: PartialWorkerReply,
    correctedQuanta: number
): Promise<void> {
    input.retireRuntime();
    const validated = validateWorkerReply(reply, input.context.sampleRate, input.channelCount);
    if (!validated) {
        input.fail('The partial recording metadata did not match the admitted capture format.');
        return;
    }
    const prefixFrames = computePrefixFrames(input.startFrame, input.endFrame, validated.sampleZeroContextFrame);
    if (prefixFrames === 0) {
        input.fail(validated.detail);
        return;
    }
    try {
        await readAndSettlePartialLoop(input, {
            sampleZeroContextFrame: validated.sampleZeroContextFrame,
            expectedFrameCount: validated.frameCount,
            prefixFrames,
            headerPatched: validated.headerPatched,
            reason: validated.reason,
            detail: validated.detail,
            correctedQuanta,
        });
    } catch (error) {
        if (input.isStillActive()) {
            input.fail(validated.detail, error);
        }
    }
}

function hasRecoverableFallbackLoopSamples(
    resources: PartialLoopResources,
    publication: ReturnType<typeof readRecordingPublication>,
    stoppedSampleCount: number | null
): boolean {
    const { tempFile } = resources;
    if (tempFile === null || recordingTempFilesBeingRead.has(tempFile)) {
        return false;
    }
    if (publication.status === 'stable' && publication.sampleCount === 0 && stoppedSampleCount === null) {
        return false;
    }
    return true;
}

async function deliverFallbackPartialLoop(
    input: DeliverPartialLoopInput,
    source: { kind: 'crash' | 'flush-timeout'; fallbackMessage: string },
    publication: ReturnType<typeof readRecordingPublication>,
    correctedQuanta: number
): Promise<void> {
    const { resources, channelCount, stoppedSampleCount, isStillActive, retireRuntime, fail } = input;
    if (!hasRecoverableFallbackLoopSamples(resources, publication, stoppedSampleCount)) {
        fail(source.fallbackMessage);
        return;
    }

    retireRuntime();
    const sampleZeroContextFrame = publication.status === 'stable' ? publication.sampleZeroContextFrame : null;
    const prefixFrames = computePrefixFrames(input.startFrame, input.endFrame, sampleZeroContextFrame);
    if (prefixFrames === 0) {
        fail(source.fallbackMessage);
        return;
    }
    let expectedFrameCount: number | undefined;
    if (stoppedSampleCount !== null && stoppedSampleCount > 0 && stoppedSampleCount % channelCount === 0) {
        expectedFrameCount = stoppedSampleCount / channelCount;
    }
    try {
        await readAndSettlePartialLoop(input, {
            sampleZeroContextFrame,
            expectedFrameCount,
            prefixFrames,
            headerPatched: false,
            reason: source.kind === 'crash' ? 'worker-crash' : 'flush-timeout',
            detail: source.fallbackMessage,
            correctedQuanta,
        });
    } catch (error) {
        if (isStillActive()) {
            logger.debug(`Loop Station partial readback failed (${source.kind})`, error);
            fail(source.fallbackMessage, error);
        }
    }
}

/** Read flushed partial PCM for a Loop Station capture and settle or fail cleanly. */
export async function deliverPartialLoopCapture(input: DeliverPartialLoopInput): Promise<void> {
    const publication = readRecordingPublication(input.control);
    if (publication.status === 'protocol-error') {
        if (input.source.kind === 'worker') {
            input.retireRuntime();
            input.fail('The recording ring protocol became invalid.');
        } else {
            input.fail(input.source.fallbackMessage);
        }
        return;
    }
    const correctedQuanta = publication.status === 'stable' ? publication.correctedQuanta : 0;
    if (input.source.kind === 'worker') {
        await deliverWorkerPartialLoop(input, input.source.reply, correctedQuanta);
        return;
    }
    await deliverFallbackPartialLoop(input, input.source, publication, correctedQuanta);
}
