import {
    RECORDING_RING_CONTROL_INTS,
    RECORDING_RING_CORRECTED_QUANTA_INDEX,
    RECORDING_RING_COUNT_HIGH_INDEX,
    RECORDING_RING_COUNT_LOW_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX,
    RECORDING_RING_SEQUENCE_INDEX,
} from '#/infra/audioWorklet/recordingRingLayout';

// Producer diagnostics are opt-in. Word zero is the release-published reason;
// Numeric operands use unsigned low/high words, with -1/-1 denoting absence;
// the final word marks a substituted silent quantum.
export const RECORDING_DIAGNOSTIC = {
    words: 24,
    reason: 0,
    currentFrame: 1,
    leftLength: 3,
    rightLength: 5,
    firstFrame: 7,
    lastFrameExclusive: 9,
    startFrame: 11,
    endFrame: 13,
    expectedFrame: 15,
    channelCount: 17,
    ringCapacity: 19,
    publishedSampleCount: 21,
    substitutedSilence: 23,
    emptyRange: 1,
    stereoChannels: 2,
    stereoCapacity: 3,
    continuity: 4,
} as const;

export function readRecordingProducerDiagnostic(words: Int32Array) {
    const reason = Atomics.load(words, RECORDING_DIAGNOSTIC.reason);
    if (reason === 0) {
        return null;
    }
    function value(index: number): number | null {
        const low = Atomics.load(words, index);
        const high = Atomics.load(words, index + 1);
        return low === -1 && high === -1 ? null : (high >>> 0) * UINT32_RADIX + (low >>> 0);
    }
    return {
        reason: [
            'none',
            'empty chosen range',
            'unequal or missing stereo channels',
            'stereo ring capacity',
            'continuity',
        ][reason],
        currentFrame: value(RECORDING_DIAGNOSTIC.currentFrame),
        substitutedSilence: Atomics.load(words, RECORDING_DIAGNOSTIC.substitutedSilence) === 1,
        leftLength: value(RECORDING_DIAGNOSTIC.leftLength),
        rightLength: value(RECORDING_DIAGNOSTIC.rightLength),
        firstFrame: value(RECORDING_DIAGNOSTIC.firstFrame),
        lastFrameExclusive: value(RECORDING_DIAGNOSTIC.lastFrameExclusive),
        startFrame: value(RECORDING_DIAGNOSTIC.startFrame),
        endFrame: value(RECORDING_DIAGNOSTIC.endFrame),
        expectedFrame: value(RECORDING_DIAGNOSTIC.expectedFrame),
        channelCount: value(RECORDING_DIAGNOSTIC.channelCount),
        ringCapacity: value(RECORDING_DIAGNOSTIC.ringCapacity),
        publishedSampleCount: value(RECORDING_DIAGNOSTIC.publishedSampleCount),
    };
}

const INVALID_RECORDING_INPUT = -1;
const UINT32_RADIX = 0x1_0000_0000;
const MAX_SAFE_HIGH_WORD = Math.floor(Number.MAX_SAFE_INTEGER / UINT32_RADIX);

export type RecordingPublicationSnapshot = {
    sequenceBefore: number | null;
    sequenceAfter: number | null;
    countLow: number | null;
    countHigh: number | null;
    frameLow: number | null;
    frameHigh: number | null;
    framePresent: number | null;
    correctedQuanta: number | null;
    sampleCount: number | null;
};
export type RecordingReadDiagnostic = { snapshot: RecordingPublicationSnapshot | null; predicate: string | null };

export type RecordingPublication =
    | {
          status: 'stable';
          sequence: number;
          sampleCount: number;
          sampleZeroContextFrame: number | null;
          /** Quanta the recorder dated past a stale `currentFrame` (see `workletFrameClock`). */
          correctedQuanta: number;
      }
    | { status: 'retry' }
    | { status: 'protocol-error' };

export function isRecordingSampleCount(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}

export function storeRecordingSampleCount(control: Int32Array, sampleCount: number): void {
    const high = Math.floor(sampleCount / UINT32_RADIX);
    const low = sampleCount - high * UINT32_RADIX;
    Atomics.store(control, RECORDING_RING_COUNT_LOW_INDEX, low);
    Atomics.store(control, RECORDING_RING_COUNT_HIGH_INDEX, high);
}

export function clearRecordingSampleZeroContextFrame(control: Int32Array): void {
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX, 0);
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX, 0);
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, 0);
}

export function storeRecordingSampleZeroContextFrame(control: Int32Array, frame: number): void {
    const high = Math.floor(frame / UINT32_RADIX);
    const low = frame - high * UINT32_RADIX;
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX, low);
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX, high);
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, 1);
}

export function storeRecordingCorrectedQuanta(control: Int32Array, correctedQuanta: number): void {
    Atomics.store(control, RECORDING_RING_CORRECTED_QUANTA_INDEX, correctedQuanta);
}

export function beginRecordingRingWrite(control: Int32Array): void {
    Atomics.add(control, RECORDING_RING_SEQUENCE_INDEX, 1);
}

export function completeRecordingRingWrite(control: Int32Array): void {
    Atomics.add(control, RECORDING_RING_SEQUENCE_INDEX, 1);
}

/** Publish a terminal fault without rewriting the accepted PCM count or clock words. */
export function publishInvalidRecordingInput(control: Int32Array): void {
    beginRecordingRingWrite(control);
    Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, INVALID_RECORDING_INPUT);
    completeRecordingRingWrite(control);
}

function recordReadPredicate(diagnostic: RecordingReadDiagnostic | undefined, predicate: string): void {
    if (diagnostic) {
        diagnostic.predicate = predicate;
    }
}

function recordPublicationSnapshot(
    diagnostic: RecordingReadDiagnostic | undefined,
    words: {
        sequenceBefore: number;
        sequenceAfter: number;
        low: number;
        high: number;
        frameLow: number;
        frameHigh: number;
        framePresent: number;
        correctedQuanta: number;
    }
): void {
    if (!diagnostic) {
        return;
    }
    const { sequenceBefore, sequenceAfter, low, high, frameLow, frameHigh, framePresent, correctedQuanta } = words;
    const count = high * UINT32_RADIX + low;
    let sampleCount: number | null = null;
    if (high <= MAX_SAFE_HIGH_WORD && Number.isSafeInteger(count)) {
        sampleCount = count;
    }
    diagnostic.snapshot = {
        sequenceBefore,
        sequenceAfter,
        countLow: low,
        countHigh: high,
        frameLow,
        frameHigh,
        framePresent,
        correctedQuanta,
        sampleCount,
    };
}

function hasInvalidPublicationWords(high: number, frameHigh: number, framePresent: number): boolean {
    return high > MAX_SAFE_HIGH_WORD || frameHigh > MAX_SAFE_HIGH_WORD || (framePresent !== 0 && framePresent !== 1);
}

export function readRecordingPublication(
    control: Int32Array,
    diagnostic?: RecordingReadDiagnostic
): RecordingPublication {
    if (control.length < RECORDING_RING_CONTROL_INTS) {
        recordReadPredicate(diagnostic, 'control.length < RECORDING_RING_CONTROL_INTS');
        return { status: 'protocol-error' };
    }

    const sequenceBefore = Atomics.load(control, RECORDING_RING_SEQUENCE_INDEX) >>> 0;
    if ((sequenceBefore & 1) !== 0) {
        return { status: 'retry' };
    }

    const low = Atomics.load(control, RECORDING_RING_COUNT_LOW_INDEX) >>> 0;
    const high = Atomics.load(control, RECORDING_RING_COUNT_HIGH_INDEX) >>> 0;
    const frameLow = Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX) >>> 0;
    const frameHigh = Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX) >>> 0;
    const framePresent = Atomics.load(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX);
    const correctedQuanta = Atomics.load(control, RECORDING_RING_CORRECTED_QUANTA_INDEX) >>> 0;
    const sequenceAfter = Atomics.load(control, RECORDING_RING_SEQUENCE_INDEX) >>> 0;
    if (sequenceBefore !== sequenceAfter || (sequenceAfter & 1) !== 0) {
        return { status: 'retry' };
    }
    if (diagnostic) {
        recordPublicationSnapshot(diagnostic, {
            sequenceBefore,
            sequenceAfter,
            low,
            high,
            frameLow,
            frameHigh,
            framePresent,
            correctedQuanta,
        });
    }
    if (hasInvalidPublicationWords(high, frameHigh, framePresent)) {
        recordReadPredicate(
            diagnostic,
            'high > MAX_SAFE_HIGH_WORD || frameHigh > MAX_SAFE_HIGH_WORD || (framePresent !== 0 && framePresent !== 1)'
        );
        return { status: 'protocol-error' };
    }

    const sampleCount = high * UINT32_RADIX + low;
    if (!isRecordingSampleCount(sampleCount)) {
        recordReadPredicate(diagnostic, '!isRecordingSampleCount(sampleCount)');
        return { status: 'protocol-error' };
    }
    if (framePresent === 0) {
        if (sampleCount !== 0 || frameLow !== 0 || frameHigh !== 0) {
            recordReadPredicate(diagnostic, 'sampleCount !== 0 || frameLow !== 0 || frameHigh !== 0');
            return { status: 'protocol-error' };
        }
        return {
            status: 'stable',
            sequence: sequenceAfter,
            sampleCount,
            sampleZeroContextFrame: null,
            correctedQuanta,
        };
    }

    const sampleZeroContextFrame = frameHigh * UINT32_RADIX + frameLow;
    if (sampleCount === 0 || !isRecordingSampleCount(sampleZeroContextFrame)) {
        recordReadPredicate(diagnostic, 'sampleCount === 0 || !isRecordingSampleCount(sampleZeroContextFrame)');
        return { status: 'protocol-error' };
    }
    return { status: 'stable', sequence: sequenceAfter, sampleCount, sampleZeroContextFrame, correctedQuanta };
}
