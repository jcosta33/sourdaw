type DecodePcm16Options = {
    signal?: AbortSignal;
    shouldContinue?: () => boolean;
};

type PcmFormat = { channels: number; rate: number };
type PcmLayout = PcmFormat & { offset: number; frames: number };

const PCM_GUID = [1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];

function matches(view: DataView, offset: number, text: string): boolean {
    return (
        offset + text.length <= view.byteLength &&
        Array.from(text).every((character, index) => view.getUint8(offset + index) === character.charCodeAt(0))
    );
}

function isExtensiblePcm(view: DataView, start: number, size: number, channels: number): boolean {
    if (size < 40) {
        return false;
    }
    const extensionSize = view.getUint16(start + 16, true);
    const mask = view.getUint32(start + 20, true);
    return (
        extensionSize >= 22 &&
        extensionSize <= size - 18 &&
        view.getUint16(start + 18, true) === 16 &&
        (mask === 0 || mask === (channels === 1 ? 4 : 3)) &&
        PCM_GUID.every((byte, index) => view.getUint8(start + 24 + index) === byte)
    );
}

function readFormat(view: DataView, start: number, size: number): PcmFormat | null {
    if (size < 16) {
        return null;
    }
    const tag = view.getUint16(start, true);
    const channels = view.getUint16(start + 2, true);
    const rate = view.getUint32(start + 4, true);
    const alignment = view.getUint16(start + 12, true);
    const bits = view.getUint16(start + 14, true);
    // Web Audio 1.0 guarantees createBuffer support in this rate range; other rates keep the existing decoder path.
    if (
        channels < 1 ||
        channels > 2 ||
        rate < 8_000 ||
        rate > 96_000 ||
        bits !== 16 ||
        alignment !== channels * 2 ||
        view.getUint32(start + 8, true) !== rate * alignment
    ) {
        return null;
    }
    if (tag === 1 || (tag === 0xfffe && isExtensiblePcm(view, start, size, channels))) {
        return { channels, rate };
    }
    return null;
}

type PcmChunks = { format: PcmFormat | null; data: { offset: number; size: number } | null };

function readPcmChunks(view: DataView, end: number): PcmChunks | null {
    let format: PcmFormat | null = null;
    let data: { offset: number; size: number } | null = null;
    let offset = 12;
    for (let count = 0; offset < end && count < 4096; count++) {
        if (offset + 8 > end) {
            return null;
        }
        const size = view.getUint32(offset + 4, true);
        const start = offset + 8;
        const next = start + size + (size & 1);
        if (next > end) {
            return null;
        }
        if (matches(view, offset, 'fmt ')) {
            if (format) {
                return null;
            }
            format = readFormat(view, start, size);
            if (!format) {
                return null;
            }
        } else if (matches(view, offset, 'data')) {
            if (!format || data) {
                return null;
            }
            data = { offset: start, size };
        }
        offset = next;
    }
    if (offset !== end) {
        return null;
    }
    return { format, data };
}

function findPcmLayout(view: DataView): PcmLayout | null {
    if (view.byteLength < 12 || !matches(view, 0, 'RIFF') || !matches(view, 8, 'WAVE')) {
        return null;
    }
    const end = view.getUint32(4, true) + 8;
    if (end !== view.byteLength) {
        return null;
    }
    const chunks = readPcmChunks(view, end);
    if (!chunks?.format || !chunks.data) {
        return null;
    }
    const { format, data } = chunks;
    if (data.size === 0 || data.size % (format.channels * 2) !== 0) {
        return null;
    }
    return { ...format, offset: data.offset, frames: data.size / (format.channels * 2) };
}

function assertActive(options?: DecodePcm16Options): void {
    if (options?.signal?.aborted || options?.shouldContinue?.() === false) {
        throw new DOMException('Audio decode aborted', 'AbortError');
    }
}

async function copyPcm(
    view: DataView,
    layout: PcmLayout,
    context: Pick<BaseAudioContext, 'sampleRate' | 'createBuffer'>,
    options?: DecodePcm16Options
): Promise<AudioBuffer> {
    assertActive(options);
    const buffer = context.createBuffer(layout.channels, layout.frames, layout.rate);
    const planes = Array.from({ length: layout.channels }, (_, channel) => buffer.getChannelData(channel));
    let sliceStart = performance.now();
    for (let start = 0; start < layout.frames; start += 16_384) {
        assertActive(options);
        const end = Math.min(start + 16_384, layout.frames);
        for (const [channel, plane] of planes.entries()) {
            for (let frame = start; frame < end; frame++) {
                plane[frame] = view.getInt16(layout.offset + (frame * layout.channels + channel) * 2, true) / 32768;
            }
        }
        if (end < layout.frames && performance.now() - sliceStart >= 12) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            sliceStart = performance.now();
        }
    }
    assertActive(options);
    return buffer;
}

/** Decode unambiguous mono or stereo PCM16 RIFF/WAVE without Web Audio's integer scaling. */
export function decodePcm16Wav(
    bytes: ArrayBuffer,
    context: Pick<BaseAudioContext, 'sampleRate' | 'createBuffer'>,
    options?: DecodePcm16Options
): Promise<AudioBuffer> | null {
    const view = new DataView(bytes);
    const layout = findPcmLayout(view);
    if (!layout || layout.rate !== context.sampleRate) {
        return null;
    }
    return copyPcm(view, layout, context, options);
}
