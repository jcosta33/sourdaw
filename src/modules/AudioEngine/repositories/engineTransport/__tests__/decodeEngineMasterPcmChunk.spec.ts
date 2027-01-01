import { describe, expect, it } from 'vitest';

import { decodeEngineMasterPcmChunk } from '../decodeEngineMasterPcmChunk';

function encodeChunk(left: readonly number[], right: readonly number[], sampleRate: number): Uint8Array {
    const bytes = new Uint8Array(8 + left.length * 8);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, left.length, true);
    view.setFloat32(4, sampleRate, true);
    for (let index = 0; index < left.length; index++) {
        view.setFloat32(8 + index * 4, left[index] ?? 0, true);
        view.setFloat32(8 + left.length * 4 + index * 4, right[index] ?? 0, true);
    }
    return bytes;
}

describe('decodeEngineMasterPcmChunk', () => {
    it('round-trips known planar left and right floats from an unaligned view byteOffset', () => {
        const left = [0.25, -0.5, 0.75, 1.0];
        const right = [-0.125, 0.375, -0.875, 0.625];
        const encoded = encodeChunk(left, right, 44_100);
        const padded = new Uint8Array(encoded.byteLength + 4);
        padded.set(encoded, 3);
        const unaligned = padded.subarray(3, 3 + encoded.byteLength);
        expect(unaligned.byteOffset % 4).not.toBe(0);

        const leftOut = new Float32Array(8).fill(99);
        const rightOut = new Float32Array(8).fill(99);
        const decoded = decodeEngineMasterPcmChunk(unaligned, 64, leftOut, rightOut);

        expect(decoded).toEqual({ frames: 4, sampleRate: 44_100 });
        expect(Array.from(leftOut.subarray(0, 4))).toEqual(left);
        expect(Array.from(rightOut.subarray(0, 4))).toEqual(right);
        // Past the decoded frame count the caller's buffers are left untouched.
        expect(leftOut[4]).toBe(99);
        expect(rightOut[4]).toBe(99);
    });

    it('clamps frames to caller capacity while reading the right block after headerFrames', () => {
        const left = [0.125, 0.25, 0.5, 1.0];
        const right = [-0.125, -0.25, -0.5, -1.0];
        const encoded = encodeChunk(left, right, 48_000);
        const leftOut = new Float32Array(4).fill(-99);
        const rightOut = new Float32Array(4).fill(-99);

        const byMax = decodeEngineMasterPcmChunk(encoded, 2, leftOut, rightOut);
        expect(byMax).toEqual({ frames: 2, sampleRate: 48_000 });
        expect(Array.from(leftOut.subarray(0, 2))).toEqual([0.125, 0.25]);
        expect(Array.from(rightOut.subarray(0, 2))).toEqual([-0.125, -0.25]);

        const shortRight = new Float32Array(1).fill(-99);
        const byOutCapacity = decodeEngineMasterPcmChunk(encoded, 64, leftOut, shortRight);
        expect(byOutCapacity.frames).toBe(1);
        expect(leftOut[0]).toBe(0.125);
        expect(shortRight[0]).toBe(-0.125);
    });

    it('returns zero frames and writes nothing for buffers shorter than the 8-byte header', () => {
        const leftOut = new Float32Array([7, 7]);
        const rightOut = new Float32Array([8, 8]);

        const decoded = decodeEngineMasterPcmChunk(new Uint8Array(7), 8, leftOut, rightOut);

        expect(decoded).toEqual({ frames: 0, sampleRate: 0 });
        expect(Array.from(leftOut)).toEqual([7, 7]);
        expect(Array.from(rightOut)).toEqual([8, 8]);
    });

    it.each([0, -48_000, Number.NaN, Number.POSITIVE_INFINITY])(
        'rejects invalid sampleRate %s without writing samples',
        (sampleRate) => {
            const encoded = encodeChunk([0.5, 0.25], [0.125, 0.75], sampleRate);
            const leftOut = new Float32Array([9, 9]);
            const rightOut = new Float32Array([9, 9]);

            const decoded = decodeEngineMasterPcmChunk(encoded, 8, leftOut, rightOut);

            expect(decoded).toEqual({ frames: 0, sampleRate: 0 });
            expect(Array.from(leftOut)).toEqual([9, 9]);
            expect(Array.from(rightOut)).toEqual([9, 9]);
        }
    );

    it('rejects a header frameCount larger than the frame pairs present in the buffer', () => {
        const encoded = encodeChunk([0.5, 0.25], [0.125, 0.75], 48_000);
        // Truncate inside the right block while header still claims 2 frames.
        const truncated = encoded.subarray(0, 20);
        const leftOut = new Float32Array([3, 3]);
        const rightOut = new Float32Array([4, 4]);

        const decoded = decodeEngineMasterPcmChunk(truncated, 8, leftOut, rightOut);

        expect(decoded).toEqual({ frames: 0, sampleRate: 0 });
        expect(Array.from(leftOut)).toEqual([3, 3]);
        expect(Array.from(rightOut)).toEqual([4, 4]);
    });

    it('accepts a zero-frame chunk with a valid sample rate and writes nothing', () => {
        const encoded = encodeChunk([], [], 48_000);
        const leftOut = new Float32Array([5]);
        const rightOut = new Float32Array([6]);

        const decoded = decodeEngineMasterPcmChunk(encoded, 8192, leftOut, rightOut);

        expect(decoded).toEqual({ frames: 0, sampleRate: 48_000 });
        expect(leftOut[0]).toBe(5);
        expect(rightOut[0]).toBe(6);
    });
});
