import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getWaveformPeaks } from '../getWaveformPeaks';

/** Peaks as the addon sends them, in a view that starts at a byte no `Float32Array` could start at. */
function wireBytes(values: number[]): Uint8Array {
    const backing = new Uint8Array(1 + values.length * Float32Array.BYTES_PER_ELEMENT);
    const view = new DataView(backing.buffer);
    for (const [index, value] of values.entries()) {
        view.setFloat32(1 + index * Float32Array.BYTES_PER_ELEMENT, value, true);
    }
    return backing.subarray(1);
}

describe('getWaveformPeaks', () => {
    const invoke = vi.fn<SourdawDesktopBridge['invoke']>();
    const invokeBinaryResponse = vi.fn<SourdawDesktopBridge['invokeBinaryResponse']>();

    beforeEach(() => {
        invoke.mockReset();
        invokeBinaryResponse.mockReset();
        Object.defineProperty(window, 'sourdaw', { configurable: true, value: { invoke, invokeBinaryResponse } });
    });

    afterEach(() => {
        Reflect.deleteProperty(window, 'sourdaw');
    });

    it('reads the bytes the addon sends as little-endian floats', async () => {
        const reply = wireBytes([-0.75, 0.5, -0.25, 1]);
        invoke.mockResolvedValue(reply);
        invokeBinaryResponse.mockResolvedValue(reply);

        await expect(getWaveformPeaks('inst1', 7, 3)).resolves.toEqual([-0.75, 0.5, -0.25, 1]);
        expect(invokeBinaryResponse).toHaveBeenCalledExactlyOnceWith('get_waveform_peaks', ['inst1', 7, 3, 0]);
    });
});
