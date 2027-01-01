import { invokeForBinaryResponse } from '#/utils/desktopBridge';

import { ensureNative } from './helpers';

/** The addon answers with little-endian `f32` bytes, in a view that may start at any byte of its buffer. */
function decodePeaks(bytes: Uint8Array): number[] {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = Math.floor(bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
    return Array.from({ length: count }, (_, index) => view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true));
}

export async function getWaveformPeaks(
    instanceId: string,
    sampleId: number,
    level: number,
    channel: number = 0
): Promise<number[]> {
    ensureNative('get_waveform_peaks');
    const bytes = await invokeForBinaryResponse({
        command: 'get_waveform_peaks',
        args: { instanceId, sampleId, level, channel },
    });

    return decodePeaks(bytes);
}
