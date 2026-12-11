import { describe, expect, it } from 'vitest';

import {
    RECORDING_RING_CONTROL_INTS,
    RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX,
    RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX,
} from '#/infra/audioWorklet/recordingRingLayout';

import { acquireRingChunk } from '../RecordingRingChunk';
import {
    beginRecordingRingWrite,
    clearRecordingSampleZeroContextFrame,
    completeRecordingRingWrite,
    publishInvalidRecordingInput,
    readRecordingPublication,
    storeRecordingCorrectedQuanta,
    storeRecordingSampleCount,
    storeRecordingSampleZeroContextFrame,
} from '../RecordingRingProtocol';

import type { RecordingAcquireDiagnostic } from '../RecordingRingChunk';

function makeControl(): Int32Array {
    return new Int32Array(new SharedArrayBuffer(RECORDING_RING_CONTROL_INTS * Int32Array.BYTES_PER_ELEMENT));
}

describe('RecordingRingProtocol', () => {
    it('captures the rejecting stable publication and reader predicate without changing the result', () => {
        const control = makeControl();
        const ring = new Float32Array(new SharedArrayBuffer(64));
        beginRecordingRingWrite(control);
        storeRecordingSampleZeroContextFrame(control, 0x1_0000_0000 + 7);
        storeRecordingSampleCount(control, 12);
        completeRecordingRingWrite(control);
        const diagnostic: RecordingAcquireDiagnostic = {
            stage: 'before-copy',
            predicate: null,
            before: { snapshot: null, predicate: null },
            after: null,
            readFrom: 13,
            ringSize: 16,
            beforeCount: null,
            afterCount: null,
        };
        expect(acquireRingChunk(ring, control, 13, diagnostic)).toEqual({ status: 'protocol-error' });
        expect(diagnostic).toMatchObject({
            stage: 'before-copy',
            predicate: 'before.sampleCount - readFrom < 0',
            readFrom: 13,
            ringSize: 16,
            beforeCount: 12,
            before: {
                snapshot: {
                    sequenceBefore: 2,
                    sequenceAfter: 2,
                    countLow: 12,
                    countHigh: 0,
                    frameLow: 7,
                    frameHigh: 1,
                    framePresent: 1,
                    correctedQuanta: 0,
                    sampleCount: 12,
                },
            },
        });
        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, -1);
        const invalid = { snapshot: null, predicate: null };
        expect(readRecordingPublication(control, invalid)).toEqual({ status: 'protocol-error' });
        expect(invalid).toMatchObject({
            snapshot: { sequenceBefore: 2, sequenceAfter: 2, framePresent: -1, sampleCount: 12 },
            predicate:
                'high > MAX_SAFE_HIGH_WORD || frameHigh > MAX_SAFE_HIGH_WORD || (framePresent !== 0 && framePresent !== 1)',
        });
    });

    it('retains distinct stable before and rejecting after publications when the producer fails during copy', () => {
        const control = makeControl();
        const ring = new Float32Array(new SharedArrayBuffer(16 * Float32Array.BYTES_PER_ELEMENT));
        ring.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        beginRecordingRingWrite(control);
        storeRecordingSampleZeroContextFrame(control, 0x1_0000_0000 + 7);
        storeRecordingSampleCount(control, 12);
        storeRecordingCorrectedQuanta(control, 3);
        completeRecordingRingWrite(control);
        let injected = false;
        const observedRing = new Proxy(ring, {
            get(target, property): unknown {
                const value = Reflect.get(target, property, target);
                if (!injected && typeof property === 'string' && /^\d+$/.test(property)) {
                    injected = true;
                    publishInvalidRecordingInput(control);
                }
                return value;
            },
        });
        const diagnostic: RecordingAcquireDiagnostic = {
            stage: 'preflight',
            predicate: null,
            before: { snapshot: null, predicate: null },
            after: null,
            readFrom: 4,
            ringSize: 16,
            beforeCount: null,
            afterCount: null,
        };

        const result = acquireRingChunk(observedRing, control, 4, diagnostic);

        expect(injected).toBe(true);
        expect(result).toEqual({ status: 'protocol-error' });
        expect(diagnostic).toEqual({
            stage: 'after-copy',
            predicate:
                'high > MAX_SAFE_HIGH_WORD || frameHigh > MAX_SAFE_HIGH_WORD || (framePresent !== 0 && framePresent !== 1)',
            readFrom: 4,
            ringSize: 16,
            beforeCount: 12,
            afterCount: null,
            before: {
                predicate: null,
                snapshot: {
                    sequenceBefore: 2,
                    sequenceAfter: 2,
                    countLow: 12,
                    countHigh: 0,
                    frameLow: 7,
                    frameHigh: 1,
                    framePresent: 1,
                    correctedQuanta: 3,
                    sampleCount: 12,
                },
            },
            after: {
                predicate:
                    'high > MAX_SAFE_HIGH_WORD || frameHigh > MAX_SAFE_HIGH_WORD || (framePresent !== 0 && framePresent !== 1)',
                snapshot: {
                    sequenceBefore: 4,
                    sequenceAfter: 4,
                    countLow: 12,
                    countHigh: 0,
                    frameLow: 7,
                    frameHigh: 1,
                    framePresent: -1,
                    correctedQuanta: 3,
                    sampleCount: 12,
                },
            },
        });
    });

    it('distinguishes an absent sample-zero receipt from frame zero', () => {
        const control = makeControl();
        clearRecordingSampleZeroContextFrame(control);
        storeRecordingSampleCount(control, 0);
        expect(readRecordingPublication(control)).toMatchObject({
            status: 'stable',
            sampleCount: 0,
            sampleZeroContextFrame: null,
        });

        beginRecordingRingWrite(control);
        storeRecordingSampleZeroContextFrame(control, 0);
        storeRecordingSampleCount(control, 1);
        completeRecordingRingWrite(control);
        expect(readRecordingPublication(control)).toMatchObject({
            status: 'stable',
            sampleCount: 1,
            sampleZeroContextFrame: 0,
        });
    });

    it('round-trips a safe sample-zero frame above the unsigned low-word boundary', () => {
        const control = makeControl();
        const frame = 0x1_0000_0000 + 37;
        beginRecordingRingWrite(control);
        storeRecordingSampleZeroContextFrame(control, frame);
        storeRecordingSampleCount(control, 128);
        completeRecordingRingWrite(control);

        expect(readRecordingPublication(control)).toMatchObject({
            status: 'stable',
            sampleCount: 128,
            sampleZeroContextFrame: frame,
        });
    });

    it('refuses an odd publication and malformed receipt states', () => {
        const control = makeControl();
        beginRecordingRingWrite(control);
        expect(readRecordingPublication(control)).toEqual({ status: 'retry' });

        completeRecordingRingWrite(control);
        storeRecordingSampleCount(control, 1);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });

        storeRecordingSampleCount(control, 0);
        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, 1);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });

        clearRecordingSampleZeroContextFrame(control);
        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX, 1);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });

        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX, 0);
        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, 2);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });

        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX, 1);
        Atomics.store(control, RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX, 0x20_0000);
        storeRecordingSampleCount(control, 1);
        expect(readRecordingPublication(control)).toEqual({ status: 'protocol-error' });
    });
});
