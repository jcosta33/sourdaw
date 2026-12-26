import { describe, it, expect, vi, beforeEach } from 'vitest';

import { audioBufferToMp3 } from '../mp3Encoder';

const mockEncoder = {
    encodeBuffer: vi.fn(),
    flush: vi.fn(),
};
/** Every packet the real encoder returned, in order. */
const encodedPackets: Uint8Array[] = [];

vi.mock('@breezystack/lamejs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@breezystack/lamejs')>();
    return {
        Mp3Encoder: vi.fn().mockImplementation(function (channels: number, rate: number, bitrate: number) {
            const encoder = new actual.Mp3Encoder(channels, rate, bitrate);
            mockEncoder.encodeBuffer.mockImplementation((left: Int16Array, right?: Int16Array) => {
                const packet = encoder.encodeBuffer(left, right);
                encodedPackets.push(packet);
                return packet;
            });
            mockEncoder.flush.mockImplementation(() => {
                const packet = encoder.flush();
                encodedPackets.push(packet);
                return packet;
            });
            return mockEncoder;
        }),
    };
});

describe('mp3Encoder', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        encodedPackets.length = 0;
    });

    it('should encode a mono AudioBuffer to MP3', async () => {
        const buffer = {
            numberOfChannels: 1,
            length: 2304, // 2 * 1152 (BLOCK size)
            sampleRate: 44100,
            getChannelData: vi.fn().mockReturnValue(new Float32Array(2304).fill(0.1)),
        };

        const result = await audioBufferToMp3(buffer);

        // 2 blocks * 1 call each + flush
        expect(mockEncoder.encodeBuffer).toHaveBeenCalledTimes(2);
        expect(mockEncoder.flush).toHaveBeenCalled();

        // One 417-byte Info frame, then every packet in the order the encoder returned it.
        const audio = Uint8Array.from(encodedPackets.flatMap((packet) => Array.from(packet)));
        expect(audio.length).toBeGreaterThan(0);
        expect(new TextDecoder().decode(result.subarray(21, 25))).toBe('Info');
        expect(result).toHaveLength(417 + audio.length);
        expect(result.subarray(417)).toEqual(audio);
    });

    it('should reject a stream the Info frame does not describe', async () => {
        const buffer = {
            numberOfChannels: 1,
            length: 2304,
            sampleRate: 44100,
            getChannelData: vi.fn().mockReturnValue(new Float32Array(2304).fill(0.1)),
        };
        // Once-implementations outrank the one the mock constructor installs.
        mockEncoder.flush.mockImplementationOnce(() => new Uint8Array());

        await expect(audioBufferToMp3(buffer)).rejects.toThrow(/bytes where \d+ were expected/);
        expect(mockEncoder.flush).toHaveBeenCalledTimes(1);
    });

    it('should call onProgress during encoding', async () => {
        const buffer = {
            numberOfChannels: 1,
            length: 1152 * 100, // Large enough to trigger yield (yieldCounter % 64 === 0)
            sampleRate: 44100,
            getChannelData: vi.fn().mockReturnValue(new Float32Array(1152 * 100)),
        };
        const onProgress = vi.fn();

        await audioBufferToMp3(buffer, 128, onProgress);

        expect(onProgress).toHaveBeenCalled();
        expect(onProgress).toHaveBeenCalledWith(1); // Final call
    });
});
