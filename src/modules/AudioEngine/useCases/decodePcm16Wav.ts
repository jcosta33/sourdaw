type DecodePcm16Options = {
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
    requireSampleRate?: number;
};

function assertActive(options?: DecodePcm16Options): void {
    if (options?.signal?.aborted || options?.shouldContinue?.() === false) {
        throw new DOMException('Audio decode aborted', 'AbortError');
    }
}

/** Decode unambiguous mono or stereo PCM16 RIFF/WAVE without Web Audio's integer scaling. */
export async function decodePcm16Wav(
    bytes: ArrayBuffer,
    context: BaseAudioContext,
    options?: DecodePcm16Options
): Promise<AudioBuffer | null> {
    const view = new DataView(bytes);
    const matches = (offset: number, text: string): boolean =>
        offset + text.length <= view.byteLength &&
        Array.from(text).every((character, index) => view.getUint8(offset + index) === character.charCodeAt(0));
    if (view.byteLength < 12 || !matches(0, 'RIFF') || !matches(8, 'WAVE')) {
        return null;
    }
    const end = view.getUint32(4, true) + 8;
    if (end !== view.byteLength) {
        return null;
    }
    let format: { channels: number; rate: number } | undefined;
    let data: { offset: number; size: number } | undefined;
    let offset = 12;
    for (let count = 0; offset < end && count < 4096; count++) {
        if (offset + 8 > end) return null;
        const size = view.getUint32(offset + 4, true);
        const start = offset + 8;
        const next = start + size + (size & 1);
        if (next > end) return null;
        if (matches(offset, 'fmt ')) {
            if (format || size < 16) return null;
            const tag = view.getUint16(start, true);
            const channels = view.getUint16(start + 2, true);
            const rate = view.getUint32(start + 4, true);
            const alignment = view.getUint16(start + 12, true);
            const bits = view.getUint16(start + 14, true);
            const pcmGuid = [1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];
            const extensible = tag === 0xfffe && size >= 40 && view.getUint16(start + 16, true) >= 22 && view.getUint16(start + 16, true) <= size - 18 &&
                view.getUint16(start + 18, true) === 16 &&
                pcmGuid.every((byte, index) => view.getUint8(start + 24 + index) === byte);
            if ((tag !== 1 && !extensible) || channels < 1 || channels > 2 || rate < 3000 || rate > 768000 ||
                bits !== 16 || alignment !== channels * 2 || view.getUint32(start + 8, true) !== rate * alignment) {
                return null;
            }
            if (extensible) {
                const mask = view.getUint32(start + 20, true);
                if (mask !== 0 && mask !== (channels === 1 ? 4 : 3)) return null;
            }
            format = { channels, rate };
        } else if (matches(offset, 'data')) {
            if (data) return null;
            data = { offset: start, size };
        }
        offset = next;
    }
    if (offset !== end || !format || !data || data.size === 0 || data.size % (format.channels * 2) !== 0 ||
        (options?.requireSampleRate !== undefined && format.rate !== options.requireSampleRate)) {
        return null;
    }
    assertActive(options);
    const frames = data.size / (format.channels * 2);
    const buffer = context.createBuffer(format.channels, frames, format.rate);
    const channels = Array.from({ length: format.channels }, (_, channel) => buffer.getChannelData(channel));
    for (let start = 0; start < frames; start += 16_384) {
        assertActive(options);
        const endFrame = Math.min(start + 16_384, frames);
        for (let frame = start; frame < endFrame; frame++) {
            for (let channel = 0; channel < format.channels; channel++) {
                channels[channel][frame] = view.getInt16(data.offset + (frame * format.channels + channel) * 2, true) / 32768;
            }
        }
        if (endFrame < frames) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    assertActive(options);
    return buffer;
}
