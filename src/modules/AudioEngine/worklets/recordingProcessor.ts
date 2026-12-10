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
 *   → { type: 'stopped', publishedSampleCount: number } total samples written
 */

import {
    beginRecordingRingWrite,
    clearRecordingSampleZeroContextFrame,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    RECORDING_DIAGNOSTIC,
    RECORDING_RING_CONTROL_BYTES,
    RECORDING_RING_CONTROL_INTS,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../models/RecordingRingProtocol';

type RecordingMsg =
    | { type: 'init'; sab: SharedArrayBuffer; channelCount?: 1 | 2; ringDiagnosticSab?: SharedArrayBuffer }
    | { type: 'start'; startFrame?: number }
    | { type: 'stop'; endFrame?: number };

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

class RecordingWorkletProcessor extends AudioWorkletProcessor {
    _target: RingTarget | null = null;
    _range: InputRange = { from: 0, until: 0, firstFrame: 0 };
    _channelCount: 1 | 2 = 1;
    _publishedSampleCount = 0;
    _nextContextFrame: number | null = null;
    _startFrame: number | undefined;
    _endFrame: number | undefined;
    _stopped = { type: 'stopped', publishedSampleCount: 0 };
    _active = false;
    _diagnostic: Int32Array | null = null;

    constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent<RecordingMsg>) => {
            switch (data.type) {
                case 'init': {
                    const sab = data.sab;
                    const control = new Int32Array(sab, 0, RECORDING_RING_CONTROL_INTS);
                    this._target = { control, ring: new Float32Array(sab, RECORDING_RING_CONTROL_BYTES) };
                    this._channelCount = data.channelCount ?? 1;
                    this._diagnostic = data.ringDiagnosticSab ? new Int32Array(data.ringDiagnosticSab) : null;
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
                    if (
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
        if (!input || input.length === 0) {
            return true;
        }

        const right = this._channelCount === 2 ? inputBus[1] : undefined;
        return this.recordRange(target, input, right);
    }

    private recordRange(target: RingTarget, left: Float32Array, right: Float32Array | undefined): boolean {
        const blockEnd = currentFrame + left.length;
        const start = this._startFrame;
        if (start !== undefined && blockEnd <= start) {
            return true;
        }

        const firstFrame = Math.max(currentFrame, start ?? currentFrame);
        const lastFrameExclusive = Math.min(blockEnd, this._endFrame ?? blockEnd);
        let rejection: number = RECORDING_DIAGNOSTIC.emptyRange;
        if (lastFrameExclusive > firstFrame) {
            rejection = this.inputRejection(target, left, right, firstFrame);
        }
        if (rejection !== 0) {
            this._range.firstFrame = firstFrame;
            this._range.until = lastFrameExclusive;
            this.recordRejection(target, left, right, rejection);
            this._active = false;
            publishInvalidRecordingInput(target.control);
            return false;
        }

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

    // Word zero is published last. Each subsequent scalar occupies unsigned low/high
    // words; -1/-1 denotes an absent optional value. No allocations on the audio thread.
    private recordRejection(
        target: RingTarget,
        left: Float32Array,
        right: Float32Array | undefined,
        reason: number
    ): void {
        const diagnostic = this._diagnostic;
        if (!diagnostic || Atomics.load(diagnostic, RECORDING_DIAGNOSTIC.reason) !== 0) {
            return;
        }
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.currentFrame, currentFrame);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.leftLength, left.length);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.rightLength, right?.length);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.firstFrame, this._range.firstFrame);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.lastFrameExclusive, this._range.until);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.startFrame, this._startFrame);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.endFrame, this._endFrame);
        this.storeDiagnosticNumber(
            diagnostic,
            RECORDING_DIAGNOSTIC.expectedFrame,
            this._nextContextFrame ?? this._startFrame
        );
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.channelCount, this._channelCount);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.ringCapacity, target.ring.length);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.publishedSampleCount, this._publishedSampleCount);
        Atomics.store(diagnostic, RECORDING_DIAGNOSTIC.reason, reason);
    }

    private storeDiagnosticNumber(target: Int32Array, index: number, value: number | undefined): void {
        if (value === undefined) {
            Atomics.store(target, index, -1);
            Atomics.store(target, index + 1, -1);
            return;
        }
        const high = Math.floor(value / 0x1_0000_0000);
        Atomics.store(target, index, value - high * 0x1_0000_0000);
        Atomics.store(target, index + 1, high);
    }

    private inputRejection(
        { ring }: RingTarget,
        left: Float32Array,
        right: Float32Array | undefined,
        firstFrame: number
    ): number {
        const stereo = this._channelCount === 2;
        if (stereo && right?.length !== left.length) {
            return RECORDING_DIAGNOSTIC.stereoChannels;
        }
        if (stereo && ring.length % 2 !== 0) {
            return RECORDING_DIAGNOSTIC.stereoCapacity;
        }
        const start = this._startFrame;
        const expected = this._nextContextFrame ?? start;
        return (!stereo && start === undefined) || expected === undefined || firstFrame === expected
            ? 0
            : RECORDING_DIAGNOSTIC.continuity;
    }

    private acknowledgeStop(): void {
        this._active = false;
        this._stopped.publishedSampleCount = this._publishedSampleCount;
        this.port.postMessage(this._stopped);
    }
}

registerProcessor('recording-processor', RecordingWorkletProcessor);
