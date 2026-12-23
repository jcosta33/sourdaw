import { afterEach, describe, expect, it, vi } from 'vitest';

import { encodeStoredPcmChannels } from '../audioBufferCacheArchive';

import type { OrdinaryStoredBuffer } from '../../transformers/ordinaryStoredAudioPcm';

function storedChannel(sample: number): OrdinaryStoredBuffer {
    const channelBlobs = [new Blob([new Float32Array([sample])])];
    return {
        format: 'blob-pcm-v1',
        sampleRate: 48_000,
        numberOfChannels: 1,
        channelBlobs,
        sizeInBytes: 4,
        lastAccessed: 0,
    };
}

describe('encoding stored PCM for a project file', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('names a channel too long to join as too large', async () => {
        const stored = storedChannel(0.25);
        const [encoded] = await encodeStoredPcmChannels(stored);
        const join = Array.prototype.join;
        // Only the join of this channel's pieces fails, as it does past the engine's string limit.
        vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: unknown[], separator?: string) {
            if (this.length === 1 && this[0] === encoded) {
                throw new RangeError('Invalid string length');
            }
            return join.call(this, separator);
        });

        await expect(encodeStoredPcmChannels(stored)).rejects.toMatchObject({ _tag: 'AudioExportTooLarge' });
    });

    it('leaves a failed read of the stored audio as it is', async () => {
        const failure = new DOMException('read failed', 'NotReadableError');
        vi.spyOn(Blob.prototype, 'arrayBuffer').mockRejectedValue(failure);

        await expect(encodeStoredPcmChannels(storedChannel(0.25))).rejects.toBe(failure);
    });
});
