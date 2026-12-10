/**
 * RecordingWorkletProcessor — captures raw PCM on the isolated audio thread.
 *
 * Runs inside an AudioWorkletGlobalScope. Writes 128-sample input blocks
 * directly into a SharedArrayBuffer ring buffer. No allocations on the hot
 * path; no postMessage during capture.
 *
 * SAB layout is shared with the worker through `RecordingRingProtocol`:
 * a sequence word, unsigned low/high count words, then the Float32 ring.
 *
 * Port protocol:
 *   ← { type: 'init', sab: SharedArrayBuffer, channelCount?: 1 | 2 }
 *       wire up a mono or frame-interleaved stereo ring before start
 *   ← { type: 'start', startFrame?: number }      begin at this frame, or immediately
 *   ← { type: 'stop', endFrame?: number }         stop before this frame, or immediately
 *   ← { type: 'stop', prefixEndFrame: number }   stop immediately, date the retained mono prefix
 *   → { type: 'stopped', publishedSampleCount: number } total samples written
 *       A prefix request also returns its end frame, prefix frame count and sample-zero frame.
 */

import {
    beginRecordingRingWrite,
    isRecordingSampleCount,
    clearRecordingSampleZeroContextFrame,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    RECORDING_RING_CONTROL_BYTES,
    RECORDING_RING_CONTROL_INTS,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../models/RecordingRingProtocol';

type RecordingMsg =
    | { type: 'init'; sab: SharedArrayBuffer; channelCount?: 1 | 2; trackStopPrefix?: true }
    | { type: 'start'; startFrame?: number }
    | { type: 'stop'; endFrame?: number; prefixEndFrame?: never }
    | { type: 'stop'; prefixEndFrame: number; endFrame?: never };

const STOP_PREFIX_GAP_CAPACITY = 32;
const GAP_WORDS = 3;

type PrefixHistory = {
    gaps: Float64Array;
    gapCount: number;
    sampleZeroContextFrame: number | null;
};

type RingTarget = { ring: Float32Array; control: Int32Array };
type InputRange = {
    from: number;
    until: number;
    firstFrame: number;
};

/**
 * Release-publish a block of samples into the SPSC ring.
 *
 * Marks publication in progress, writes every sample into the ring with
 * wrap-around, publishes the full cumulative count, then marks publication
 * complete. The sequence transition is the consumer's copy fence: a reader
 * accepts PCM only when the same even sequence and cumulative count bracket
 * the copy. Returns the new cumulative count for assertion.
 *
 * Hot-path safe: no allocation, no blocking; reused by `process`.
 */
export function writeRingRelease(
    ring: Float32Array,
    control: Int32Array,
    head: number,
    left: Float32Array,
    position: number | InputRange,
    right?: Float32Array
): number {
    let from = 0;
    let until = left.length;
    let firstFrame: number;
    if (typeof position === 'number') {
        firstFrame = position;
    } else {
        ({ from, until, firstFrame } = position);
    }
    const ringSize = ring.length;
    const nextHead = head + (until - from) * (right ? 2 : 1);
    // An odd sequence invalidates any concurrent consumer copy before the
    // producer can overwrite a ring slot.
    beginRecordingRingWrite(control);
    if (head === 0) {
        storeRecordingSampleZeroContextFrame(control, firstFrame);
    }
    if (right) {
        for (let frame = from; frame < until; frame++) {
            const offset = head + (frame - from) * 2;
            ring[offset % ringSize] = left[frame] ?? 0;
            ring[(offset + 1) % ringSize] = right[frame] ?? 0;
        }
    } else {
        for (let index = from; index < until; index++) {
            ring[(head + index - from) % ringSize] = left[index] ?? 0;
        }
    }
    storeRecordingSampleCount(control, nextHead);
    // The even sequence release-publishes both the count words and samples.
    completeRecordingRingWrite(control);
    return nextHead;
}

/** Web Audio's render quantum: the most frames one `process` call carries. */
const RENDER_QUANTUM_FRAMES = 128;

class RecordingWorkletProcessor extends AudioWorkletProcessor {
    _target: RingTarget | null = null;
    _range: InputRange = { from: 0, until: 0, firstFrame: 0 };
    _silence = new Float32Array(RENDER_QUANTUM_FRAMES);
    _channelCount: 1 | 2 = 1;
    _publishedSampleCount = 0;
    _nextContextFrame: number | null = null;
    _startFrame: number | undefined;
    _endFrame: number | undefined;
    _stopped = { type: 'stopped', publishedSampleCount: 0 };
    private prefixHistory: PrefixHistory | null = null;
    private readonly stoppedWithPrefix = {
        type: 'stopped',
        publishedSampleCount: 0,
        prefixEndFrame: 0,
        prefixFrameCount: null as number | null,
        sampleZeroContextFrame: null as number | null,
    };
    _active = false;

    constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent<RecordingMsg>) => {
            switch (data.type) {
                case 'init': {
                    const sab = data.sab;
                    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
                    this._target = { control, ring: new Float32Array(sab, RECORDING_RING_CONTROL_BYTES) };
                    this._channelCount = data.channelCount ?? 1;
                    this.prefixHistory =
                        data.trackStopPrefix && this._channelCount === 1
                            ? {
                                  gaps: new Float64Array(STOP_PREFIX_GAP_CAPACITY * GAP_WORDS),
                                  gapCount: 0,
                                  sampleZeroContextFrame: null,
                              }
                            : null;
                    this._publishedSampleCount = 0;
                    this._nextContextFrame = null;
                    this._startFrame = undefined;
                    this._endFrame = undefined;
                    Atomics.store(control, 0, 0);
                    storeRecordingSampleCount(control, 0);
                    clearRecordingSampleZeroContextFrame(control);
                    break;
                }
                case 'start':
                    this._startFrame = data.startFrame;
                    this._active = true;
                    break;
                case 'stop':
                    if (data.prefixEndFrame !== undefined) {
                        this.acknowledgePrefixStop(data.prefixEndFrame);
                    } else if (
                        data.endFrame === undefined ||
                        (this._active && this._nextContextFrame !== null && data.endFrame <= this._nextContextFrame)
                    ) {
                        this.acknowledgeStop();
                    } else if (this._active && this._endFrame === undefined) {
                        this._endFrame = data.endFrame;
                    }
                    break;
            }
        };
    }

    process(inputs: Float32Array[][]): boolean {
        const target = this._target;
        if (!this._active || !target) {
            return true;
        }
        const inputBus = inputs[0];
        const input = inputBus?.[0];
        if (!inputBus || !input || input.length === 0) {
            return this.recordSilentQuantum(target);
        }

        const right = this._channelCount === 2 ? inputBus[1] : undefined;
        return this.recordRange(target, input, right);
    }

    /**
     * Web Audio hands a node no channels for a quantum in which nothing upstream is actively
     * processing, which is silence. Once a take is placed on the frame clock, that quantum is
     * recorded as silence on its own frames, so the take stays contiguous and a timed Finish
     * inside it is still reached. An untimed take before its first frame skips it, keeping its
     * sample zero on the first frame that carried input.
     */
    private recordSilentQuantum(target: RingTarget): boolean {
        if (this._nextContextFrame === null && this._startFrame === undefined) {
            return true;
        }
        const silence = this._silence;
        return this.recordRange(target, silence, this._channelCount === 2 ? silence : undefined);
    }

    private recordRange(target: RingTarget, left: Float32Array, right: Float32Array | undefined): boolean {
        const blockEnd = currentFrame + left.length;
        const start = this._startFrame;
        if (start !== undefined && blockEnd <= start) {
            return true;
        }

        const firstFrame = Math.max(currentFrame, start ?? currentFrame);
        const lastFrameExclusive = Math.min(blockEnd, this._endFrame ?? blockEnd);
        if (lastFrameExclusive <= firstFrame || !this.hasCompleteInput(target, left, right, firstFrame)) {
            this._active = false;
            publishInvalidRecordingInput(target.control);
            return false;
        }

        this.rememberInputGap(firstFrame);
        const range = this._range;
        range.from = firstFrame - currentFrame;
        range.until = lastFrameExclusive - currentFrame;
        range.firstFrame = firstFrame;
        this._publishedSampleCount = writeRingRelease(
            target.ring,
            target.control,
            this._publishedSampleCount,
            left,
            range,
            right
        );
        this._nextContextFrame = lastFrameExclusive;
        if (lastFrameExclusive === this._endFrame) {
            this.acknowledgeStop();
        }
        return true;
    }

    private hasCompleteInput(
        { ring }: RingTarget,
        left: Float32Array,
        right: Float32Array | undefined,
        firstFrame: number
    ): boolean {
        const stereo = this._channelCount === 2;
        if (stereo && (right?.length !== left.length || ring.length % 2 !== 0)) {
            return false;
        }
        const start = this._startFrame;
        const expected = this._nextContextFrame ?? start;
        if (this.prefixHistory && start === undefined) {
            return isRecordingSampleCount(firstFrame) && (expected === undefined || firstFrame >= expected);
        }
        return (!stereo && start === undefined) || expected === undefined || firstFrame === expected;
    }

    private rememberInputGap(firstFrame: number): void {
        const history = this.prefixHistory;
        if (!history) {
            return;
        }
        const previousEnd = this._nextContextFrame;
        if (previousEnd === null) {
            history.sampleZeroContextFrame = firstFrame;
        } else if (firstFrame > previousEnd) {
            const gap = (history.gapCount % STOP_PREFIX_GAP_CAPACITY) * GAP_WORDS;
            history.gaps[gap] = previousEnd;
            history.gaps[gap + 1] = firstFrame;
            history.gaps[gap + 2] = this._publishedSampleCount;
            history.gapCount++;
        }
    }

    private prefixFramesAt(endFrame: number): number | null {
        const history = this.prefixHistory;
        if (!history || this._startFrame !== undefined || !isRecordingSampleCount(endFrame)) {
            return null;
        }
        const zero = history.sampleZeroContextFrame;
        if (zero === null || endFrame <= zero) {
            return 0;
        }
        if (this._nextContextFrame !== null && endFrame >= this._nextContextFrame) {
            return this._publishedSampleCount;
        }
        const oldest = Math.max(0, history.gapCount - STOP_PREFIX_GAP_CAPACITY);
        for (let index = history.gapCount - 1; index >= oldest; index--) {
            const gap = (index % STOP_PREFIX_GAP_CAPACITY) * GAP_WORDS;
            if (endFrame >= history.gaps[gap]!) {
                // Inside the gap no PCM was emitted. After it, PCM is contiguous up to this boundary.
                return history.gaps[gap + 2]! + Math.max(0, endFrame - history.gaps[gap + 1]!);
            }
        }
        return oldest === 0 ? endFrame - zero : null;
    }

    private acknowledgePrefixStop(endFrame: number): void {
        const message = this.stoppedWithPrefix;
        message.prefixFrameCount =
            this._active || this._publishedSampleCount === 0 ? this.prefixFramesAt(endFrame) : null;
        message.prefixEndFrame = endFrame;
        message.sampleZeroContextFrame = this.prefixHistory?.sampleZeroContextFrame ?? null;
        message.publishedSampleCount = this._publishedSampleCount;
        this._active = false;
        this.port.postMessage(message);
    }

    private acknowledgeStop(): void {
        this._active = false;
        this._stopped.publishedSampleCount = this._publishedSampleCount;
        this.port.postMessage(this._stopped);
    }
}

registerProcessor('recording-processor', RecordingWorkletProcessor);
