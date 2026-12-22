import { Mp3Encoder } from '@breezystack/lamejs';
import { describe, expect, it } from 'vitest';

import { createMp3InfoFrame } from '../createMp3InfoFrame';

/**
 * A reader written from "Mp3 Info Tag rev 1 specifications, draft 0"
 * (http://gabriel.mp3-tech.org/mp3infotag.html), not from the writer. Offsets count from "Info".
 */
function readInfoFrame(bytes: Uint8Array, sideInfoBytes: number) {
    const info = 4 + sideInfoBytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const text = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));
    const delayHigh = view.getUint8(info + 141);
    const shared = view.getUint8(info + 142);
    const paddingLow = view.getUint8(info + 143);
    return {
        header: Array.from(bytes.subarray(0, 4)),
        sideInfo: Array.from(bytes.subarray(4, info)),
        tag: text(info, 4),
        flags: view.getUint32(info + 4),
        frames: view.getUint32(info + 8),
        byteCount: view.getUint32(info + 12),
        toc: Array.from(bytes.subarray(info + 16, info + 116)),
        quality: view.getUint32(info + 116),
        encoder: text(info + 120, 9),
        revisionAndMethod: view.getUint8(info + 129),
        lowpassReplayGainAndFlags: Array.from(bytes.subarray(info + 130, info + 140)),
        bitRate: view.getUint8(info + 140),
        delay: (delayHigh << 4) | (shared >> 4),
        padding: ((shared & 0x0f) << 8) | paddingLow,
        misc: view.getUint8(info + 144),
        gainPresetMusicLengthAndMusicCrc: Array.from(bytes.subarray(info + 145, info + 154)),
        tagCrc: view.getUint16(info + 154),
        crcOffset: info + 154,
        rest: Array.from(bytes.subarray(info + 156)),
    };
}

function reverseBits(value: number, width: number): number {
    let reversed = 0;
    for (let bit = 0; bit < width; bit++) {
        reversed |= ((value >> bit) & 1) << (width - 1 - bit);
    }
    return reversed;
}

/** CRC-16/ARC computed the other way round: MSB-first over reversed bytes, then reversed. */
function referenceCrc(bytes: Uint8Array): number {
    let remainder = 0;
    for (const byte of bytes) {
        remainder ^= reverseBits(byte, 8) << 8;
        for (let bit = 0; bit < 8; bit++) {
            remainder <<= 1;
            if (remainder & 0x10000) {
                remainder ^= 0x18005;
            }
        }
    }
    return reverseBits(remainder, 16);
}

const zeros = (length: number) => Array.from({ length }, () => 0);
const LINEAR_TOC = Array.from({ length: 100 }, (_, entry) => Math.floor(entry * 2.56));

/** Encode noise with the real encoder, in the 1152-frame blocks the product uses. */
function encodeWithLame(input: { frames: number; channels: number; rate: number; kbps: number }): Uint8Array {
    const encoder = new Mp3Encoder(input.channels, input.rate, input.kbps);
    let state = 1;
    const noise = Int16Array.from({ length: input.frames }, () => {
        state = (state * 48271) % 2147483647;
        return (state % 20000) - 10000;
    });
    const packets: Uint8Array[] = [];
    for (let start = 0; start < input.frames; start += 1152) {
        const block = noise.slice(start, start + 1152);
        packets.push(encoder.encodeBuffer(block, input.channels === 2 ? block : undefined));
    }
    packets.push(encoder.flush());
    const stream = new Uint8Array(packets.reduce((total, packet) => total + packet.length, 0));
    let offset = 0;
    for (const packet of packets) {
        stream.set(packet, offset);
        offset += packet.length;
    }
    return stream;
}

/** Step from header to header; returns each frame's header. */
function walkFrames(stream: Uint8Array, rate: number, kbps: number) {
    const headers: { bytes: number[]; padded: boolean }[] = [];
    let offset = 0;
    while (offset < stream.length) {
        expect(stream[offset]).toBe(0xff);
        expect(stream[offset + 1]).toBe(0xfb);
        const padded = (stream[offset + 2]! & 0x02) !== 0;
        headers.push({ bytes: Array.from(stream.subarray(offset, offset + 4)), padded });
        offset += Math.floor((144000 * kbps) / rate) + (padded ? 1 : 0);
    }
    expect(offset).toBe(stream.length);
    return headers;
}

describe('createMp3InfoFrame', () => {
    it('describes a one-second stereo 44.1 kHz 128 kbps stream', () => {
        // 576 + 44100 = 44676, 900 past a frame: 252 would be under 576, so 1404 of padding and 40
        // frames. A frame is 417 bytes and 42300/44100 over, so 38 of the 40 are padded: 16718 bytes.
        const { bytes, streamByteCount } = createMp3InfoFrame({
            sourceFrames: 44100,
            channels: 2,
            sampleRate: 44100,
            bitRateKbps: 128,
        });

        expect(bytes).toHaveLength(417);
        expect(streamByteCount).toBe(417 + 16718);
        expect(readInfoFrame(bytes, 32)).toEqual({
            header: [0xff, 0xfb, 0x90, 0x04],
            sideInfo: zeros(32),
            tag: 'Info',
            flags: 0x0f,
            frames: 40,
            byteCount: 17135,
            toc: LINEAR_TOC,
            quality: 57,
            encoder: 'LAME3.98r',
            revisionAndMethod: 0x01,
            lowpassReplayGainAndFlags: zeros(10),
            bitRate: 128,
            delay: 576,
            padding: 1404,
            misc: 0x44,
            gainPresetMusicLengthAndMusicCrc: zeros(9),
            tagCrc: referenceCrc(bytes.subarray(0, 190)),
            crcOffset: 190,
            rest: zeros(417 - 192),
        });
    });

    it('describes a short mono 48 kHz 96 kbps stream', () => {
        // 576 + 1000 = 1576, 424 past a frame: 728 of padding, two 288-byte frames, never padded.
        const { bytes, streamByteCount } = createMp3InfoFrame({
            sourceFrames: 1000,
            channels: 1,
            sampleRate: 48000,
            bitRateKbps: 96,
        });

        expect(bytes).toHaveLength(288);
        expect(streamByteCount).toBe(864);
        expect(readInfoFrame(bytes, 17)).toMatchObject({
            header: [0xff, 0xfb, 0x74, 0xc4],
            sideInfo: zeros(17),
            tag: 'Info',
            frames: 2,
            byteCount: 864,
            bitRate: 96,
            delay: 576,
            padding: 728,
            misc: 0x80,
            tagCrc: referenceCrc(bytes.subarray(0, 175)),
            crcOffset: 175,
        });
    });

    it('refuses a sample rate the tag cannot describe', () => {
        expect(() => createMp3InfoFrame({ sourceFrames: 1, channels: 2, sampleRate: 96000, bitRateKbps: 192 })).toThrow(
            'not 96000 Hz'
        );
    });

    it.each([
        { rate: 44100, channels: 2 as const, kbps: 128, tagBitRate: 128 },
        { rate: 44100, channels: 1 as const, kbps: 96, tagBitRate: 96 },
        // The tag has one byte for the bitrate, so it saturates.
        { rate: 44100, channels: 2 as const, kbps: 320, tagBitRate: 255 },
        { rate: 48000, channels: 2 as const, kbps: 192, tagBitRate: 192 },
    ])('counts the frames and bytes LAME writes: $rate Hz, $channels ch, $kbps kbps', (row) => {
        const { rate, channels, kbps, tagBitRate } = row;
        for (const frames of [0, 1, 575, 576, 577, 1152, 1153, 10000, 44100]) {
            const stream = encodeWithLame({ frames, channels, rate, kbps });
            const audio = walkFrames(stream, rate, kbps);
            const { bytes, streamByteCount } = createMp3InfoFrame({
                sourceFrames: frames,
                channels,
                sampleRate: rate,
                bitRateKbps: kbps,
            });
            const tag = readInfoFrame(bytes, channels === 2 ? 32 : 17);

            expect({ frames, count: tag.frames }).toEqual({ frames, count: audio.length });
            expect({ frames, bytes: tag.byteCount }).toEqual({ frames, bytes: bytes.length + stream.length });
            expect(streamByteCount).toBe(tag.byteCount);
            expect(tag.bitRate).toBe(tagBitRate);
            // The tag frame is an unpadded frame of the same stream.
            const [first] = audio;
            expect(tag.header).toEqual([0xff, 0xfb, first!.bytes[2]! & 0xfd, first!.bytes[3]]);
        }
    });

    it('is exercised by a 44.1 kHz stream that mixes padded and unpadded frames', () => {
        const stream = encodeWithLame({ frames: 44100, channels: 2, rate: 44100, kbps: 128 });
        const padded = walkFrames(stream, 44100, 128).map((frame) => frame.padded);

        expect(new Set(padded)).toEqual(new Set([true, false]));
    });
});
