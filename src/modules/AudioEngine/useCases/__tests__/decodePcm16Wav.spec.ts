import { describe, expect, it, vi } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { decodePcm16Wav } from '../decodePcm16Wav';

const context = {
    sampleRate: 48_000,
    createBuffer: (channels: number, length: number, rate: number) => MockAudioBuffer.create(channels, length, rate),
};

function wave(options: { rate?: number; frames?: number; extensible?: boolean } = {}): ArrayBuffer {
    const { rate = 48_000, frames = 3, extensible = false } = options;
    const fmtSize = extensible ? 40 : 16;
    const dataOffset = 12 + 10 + 8 + fmtSize + 8;
    const bytes = new ArrayBuffer(dataOffset + frames * 4);
    const view = new DataView(bytes);
    const text = (at: number, value: string) => {
        for (const [i, char] of [...value].entries()) {
            view.setUint8(at + i, char.charCodeAt(0));
        }
    };
    text(0, 'RIFF');
    view.setUint32(4, bytes.byteLength - 8, true);
    text(8, 'WAVE');
    text(12, 'JUNK');
    view.setUint32(16, 1, true);
    text(22, 'fmt ');
    view.setUint32(26, fmtSize, true);
    view.setUint16(30, extensible ? 0xfffe : 1, true);
    view.setUint16(32, 2, true);
    view.setUint32(34, rate, true);
    view.setUint32(38, rate * 4, true);
    view.setUint16(42, 4, true);
    view.setUint16(44, 16, true);
    if (extensible) {
        view.setUint16(46, 22, true);
        view.setUint16(48, 16, true);
        view.setUint32(50, 3, true);
        new Uint8Array(bytes, 54, 16).set([1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113]);
    }
    text(dataOffset - 8, 'data');
    view.setUint32(dataOffset - 4, frames * 4, true);
    for (let frame = 0; frame < frames; frame++) {
        view.setInt16(dataOffset + frame * 4, frame === 0 ? -32768 : 20000, true);
        view.setInt16(dataOffset + frame * 4 + 2, 32767, true);
    }
    return bytes;
}

describe('decodePcm16Wav', () => {
    it.each([false, true])('decodes stereo PCM16 with padded preceding chunks (extensible %s)', async (extensible) => {
        const result = await decodePcm16Wav(wave({ extensible }), context);
        expect(result?.sampleRate).toBe(48_000);
        expect([...result!.getChannelData(0)]).toEqual([-1, 20000 / 32768, 20000 / 32768]);
        expect([...result!.getChannelData(1)]).toEqual(Array(3).fill(32767 / 32768));
    });

    it('declines differing peer rates and malformed, non-PCM and RF64 containers', async () => {
        expect(await decodePcm16Wav(wave({ rate: 44_100 }), context)).toBeNull();
        expect(await decodePcm16Wav(wave({ rate: 3_000 }), { ...context, sampleRate: 3_000 })).toBeNull();
        expect(await decodePcm16Wav(wave({ rate: 192_000 }), { ...context, sampleRate: 192_000 })).toBeNull();
        for (const change of [
            (view: DataView) => view.setUint16(30, 3, true),
            (view: DataView) => view.setUint32(4, 10, true),
            (view: DataView) => {
                new Uint8Array(view.buffer, 22, 4).set([100, 97, 116, 97]);
            },
            (view: DataView) => {
                new Uint8Array(view.buffer).set([82, 70, 54, 52]);
            },
        ]) {
            const bytes = wave();
            change(new DataView(bytes));
            expect(await decodePcm16Wav(bytes, context)).toBeNull();
        }
    });

    it('cancels after yielding during a large conversion', async () => {
        const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(20);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 0);
        try {
            await expect(
                decodePcm16Wav(wave({ frames: 32_769 }), context, { signal: controller.signal })
            ).rejects.toMatchObject({
                name: 'AbortError',
            });
        } finally {
            clock.mockRestore();
        }
    });
});
