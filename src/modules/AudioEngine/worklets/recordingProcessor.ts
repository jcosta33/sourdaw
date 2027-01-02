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
 *   ← { type: 'init', sab: SharedArrayBuffer, channelCount?: 1 | 2, inputChannel?: 0 | 1 }
 *       wire up a mono or frame-interleaved stereo ring before start
 *   ← { type: 'start', startFrame?: number, allowLateStart?: true }
 *       begin at this frame, or immediately; with allowLateStart, start at blockStart if missed
 *   ← { type: 'stop', endFrame?: number }         stop before this frame, or immediately
 *   ← { type: 'stop', prefixEndFrame: number }   stop immediately, date the retained prefix
 *   → { type: 'stopped', publishedSampleCount: number } total samples written
 *       A prefix request also returns its end frame, prefix frame count and sample-zero frame.
 */

import { RECORDING_RING_CONTROL_BYTES, RECORDING_RING_CONTROL_INTS } from '#/infra/audioWorklet/recordingRingLayout';
import { advanceWorkletFrameClock, createWorkletFrameClock } from '#/infra/audioWorklet/workletFrameClock';

import {
    beginRecordingRingWrite,
    isRecordingSampleCount,
    clearRecordingSampleZeroContextFrame,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    RECORDING_DIAGNOSTIC,
    storeRecordingCorrectedQuanta,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../models/RecordingRingProtocol';

type RecordingMsg =
    | {
          type: 'init';
          sab: SharedArrayBuffer;
          channelCount?: 1 | 2;
          inputChannel?: 0 | 1;
          trackStopPrefix?: true;
          ringDiagnosticSab?: SharedArrayBuffer;
      }
    | { type: 'start'; startFrame?: number; allowLateStart?: true }
    | { type: 'stop'; endFrame?: number; prefixEndFrame?: never }
    | { type: 'stop'; prefixEndFrame: number; endFrame?: never };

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
    _inputChannel: 0 | 1 = 0;
    _publishedSampleCount = 0;
    _correctedQuanta = 0;
    _clock = createWorkletFrameClock();
    _nextContextFrame: number | null = null;
    _startFrame: number | undefined;
    private _allowLateStart = false;
    private _closed = false;
    _endFrame: number | undefined;
    _stopped = { type: 'stopped', publishedSampleCount: 0 };
    private stopPrefixEnabled = false;
    private readonly stoppedWithPrefix = {
        type: 'stopped',
        publishedSampleCount: 0,
        prefixEndFrame: 0,
        prefixFrameCount: null as number | null,
        sampleZeroContextFrame: null as number | null,
    };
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
                    this._inputChannel = this._channelCount === 1 && data.inputChannel === 1 ? 1 : 0;
                    this.stopPrefixEnabled = data.trackStopPrefix === true;
                    this._diagnostic = data.ringDiagnosticSab ? new Int32Array(data.ringDiagnosticSab) : null;
                    this._publishedSampleCount = 0;
                    this._correctedQuanta = 0;
                    this._nextContextFrame = null;
                    this._startFrame = undefined;
                    this._allowLateStart = false;
                    this._closed = false;
                    this._endFrame = undefined;
                    Atomics.store(control, 0, 0);
                    storeRecordingSampleCount(control, 0);
                    clearRecordingSampleZeroContextFrame(control);
                    storeRecordingCorrectedQuanta(control, 0);
                    break;
                }
                case 'start':
                    if (this._publishedSampleCount > 0 || this._nextContextFrame !== null || this._closed) {
                        break;
                    }
                    this._startFrame = data.startFrame;
                    this._allowLateStart = data.allowLateStart === true;
                    this._active = true;
                    break;
                case 'stop':
                    this.stop(data);
                    break;
            }
        };
    }

    private stop(data: Extract<RecordingMsg, { type: 'stop' }>): void {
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
    }

    process(inputs: Float32Array[][]): boolean {
        advanceWorkletFrameClock(this._clock, currentFrame, RENDER_QUANTUM_FRAMES);
        const target = this._target;
        if (!this._active || !target) {
            return true;
        }
        const inputBus = inputs[0];
        const input = inputBus?.[0];
        if (!inputBus || !input || input.length === 0) {
            return this.recordSilentQuantum(target, inputBus);
        }

        if (this._channelCount === 2) {
            return this.recordRange(target, input, inputBus[1], inputBus);
        }
        let monoSource = input;
        if (this._inputChannel === 1) {
            const secondary = inputBus[1];
            monoSource = secondary && secondary.length > 0 ? secondary : this._silence;
        }
        return this.recordRange(target, monoSource, undefined, inputBus);
    }

    /**
     * Web Audio hands a node no channels for a quantum in which nothing upstream is actively
     * processing, which is silence. Once a take is placed on the frame clock, that quantum is
     * recorded as silence on its own frames, so the take stays contiguous and a timed Finish
     * inside it is still reached. An untimed take before its first frame skips it, keeping its
     * sample zero on the first frame that carried input.
     */
    private recordSilentQuantum(target: RingTarget, inputBus: Float32Array[] | undefined): boolean {
        if (this._nextContextFrame === null && this._startFrame === undefined) {
            return true;
        }
        const silence = this._silence;
        return this.recordRange(target, silence, this._channelCount === 2 ? silence : undefined, inputBus);
    }

    private recordRange(
        target: RingTarget,
        left: Float32Array,
        right: Float32Array | undefined,
        inputBus: Float32Array[] | undefined
    ): boolean {
        const blockStart = this._clock.frame;
        const blockEnd = blockStart + left.length;
        const start = this._startFrame;
        if (start !== undefined && blockEnd <= start) {
            return true;
        }

        const firstFrame = Math.max(blockStart, start ?? blockStart);
        const lastFrameExclusive = Math.min(blockEnd, this._endFrame ?? blockEnd);
        let rejection: number = RECORDING_DIAGNOSTIC.emptyRange;
        if (lastFrameExclusive > firstFrame) {
            rejection = this.inputRejection(target, left, right, firstFrame);
        }
        if (rejection !== 0) {
            this._range.firstFrame = firstFrame;
            this._range.until = lastFrameExclusive;
            this.recordRejection(target, rejection, inputBus, left);
            this._active = false;
            this._closed = true;
            publishInvalidRecordingInput(target.control);
            return false;
        }

        const range = this._range;
        range.from = firstFrame - blockStart;
        range.until = lastFrameExclusive - blockStart;
        range.firstFrame = firstFrame;
        if (this._clock.corrected) {
            this._correctedQuanta++;
            storeRecordingCorrectedQuanta(target.control, this._correctedQuanta);
        }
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

    // Word zero is published last. Numeric operands use unsigned low/high words;
    // -1/-1 denotes absence. No allocations on the audio thread.
    private recordRejection(
        target: RingTarget,
        reason: number,
        inputBus: Float32Array[] | undefined,
        left: Float32Array
    ): void {
        const diagnostic = this._diagnostic;
        if (!diagnostic || Atomics.load(diagnostic, RECORDING_DIAGNOSTIC.reason) !== 0) {
            return;
        }
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.currentFrame, currentFrame);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.leftLength, inputBus?.[0]?.length);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.rightLength, inputBus?.[1]?.length);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.firstFrame, this._range.firstFrame);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.lastFrameExclusive, this._range.until);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.startFrame, this._startFrame);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.endFrame, this._endFrame);
        this.storeDiagnosticNumber(
            diagnostic,
            RECORDING_DIAGNOSTIC.expectedFrame,
            this._nextContextFrame ?? (this._allowLateStart ? undefined : this._startFrame)
        );
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.channelCount, this._channelCount);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.ringCapacity, target.ring.length);
        this.storeDiagnosticNumber(diagnostic, RECORDING_DIAGNOSTIC.publishedSampleCount, this._publishedSampleCount);
        Atomics.store(diagnostic, RECORDING_DIAGNOSTIC.substitutedSilence, left === this._silence ? 1 : 0);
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
        const expected = this._nextContextFrame ?? (this._allowLateStart ? undefined : this._startFrame);
        return expected === undefined || firstFrame === expected ? 0 : RECORDING_DIAGNOSTIC.continuity;
    }

    private prefixFramesAt(
        endFrame: number,
        sampleZeroContextFrame: number | null,
        publishedFrames: number
    ): number | null {
        if (!this.stopPrefixEnabled || !isRecordingSampleCount(endFrame)) {
            return null;
        }
        if (!this._active && this._publishedSampleCount !== 0) {
            return null;
        }
        if (sampleZeroContextFrame === null) {
            return 0;
        }
        return Math.max(0, Math.min(endFrame - sampleZeroContextFrame, publishedFrames));
    }

    private acknowledgePrefixStop(endFrame: number): void {
        // Every accepted frame is contiguous on the corrected clock. The final
        // accepted end and the published frame count therefore recover sample zero.
        const nextFrame = this._nextContextFrame;
        const publishedFrames = this._publishedSampleCount / this._channelCount;
        const sampleZeroContextFrame =
            this.stopPrefixEnabled && nextFrame !== null ? nextFrame - publishedFrames : null;
        const message = this.stoppedWithPrefix;
        message.prefixFrameCount = this.prefixFramesAt(endFrame, sampleZeroContextFrame, publishedFrames);
        message.prefixEndFrame = endFrame;
        message.sampleZeroContextFrame = sampleZeroContextFrame;
        message.publishedSampleCount = this._publishedSampleCount;
        this._active = false;
        this._closed = true;
        this.port.postMessage(message);
    }

    private acknowledgeStop(): void {
        this._active = false;
        this._closed = true;
        this._stopped.publishedSampleCount = this._publishedSampleCount;
        this.port.postMessage(this._stopped);
    }
}

registerProcessor('recording-processor', RecordingWorkletProcessor);
