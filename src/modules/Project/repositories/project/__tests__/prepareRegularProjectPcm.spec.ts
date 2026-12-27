import { describe, expect, it, vi } from 'vitest';

import { prepareRegularProjectPcm, ProjectPcmDestinationError } from '../prepareRegularProjectPcm';

describe('deferred project PCM geometry', () => {
    it('rejects a frame count outside the AudioBuffer argument range after reading a bounded window', async () => {
        const byteLength = (0xffff_ffff + 1) * Float32Array.BYTES_PER_ELEMENT;
        const channel = { path: 'pcm/channel', byteLength, sha256: 'sha256:unused' };
        const slice = vi.fn((start: number, end: number) => ({
            arrayBuffer: async () => new ArrayBuffer(end - start),
        }));
        const createBuffer = vi.fn();
        await expect(
            prepareRegularProjectPcm(
                { bufferId: 'oversized', sampleRate: 48_000, channels: [channel] },
                byteLength,
                () => {},
                {
                    createBuffer,
                    openChannel: async () => ({
                        size: byteLength,
                        slice,
                        arrayBuffer: async () => {
                            throw new Error('whole read');
                        },
                    }),
                    defer: true,
                }
            )
        ).rejects.toBeInstanceOf(ProjectPcmDestinationError);
        expect(slice).toHaveBeenCalledExactlyOnceWith(0, 256 * 1024);
        expect(createBuffer).not.toHaveBeenCalled();
    });
});
