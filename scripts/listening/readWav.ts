/** RIFF/WAVE reader and a small writer used by specs for round trips. */

export type WavData = {
    sampleRate: number;
    channels: Float32Array[];
    length: number;
};

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

type FormatChunk = {
    format: number;
    channels: number;
    sampleRate: number;
    blockAlign: number;
    bits: number;
};

function tag(view: DataView, offset: number): string {
    return String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3)
    );
}

function parseFormat(view: DataView, bodyOffset: number, size: number): FormatChunk {
    if (size < 16) {
        throw new Error(`WAV fmt chunk is too small (${size} bytes).`);
    }
    let format = view.getUint16(bodyOffset, true);
    if (format === FORMAT_EXTENSIBLE) {
        if (size < 40) {
            throw new Error(`WAV extensible fmt chunk is too small (${size} bytes).`);
        }
        format = view.getUint16(bodyOffset + 24, true);
    }
    return {
        format,
        channels: view.getUint16(bodyOffset + 2, true),
        sampleRate: view.getUint32(bodyOffset + 4, true),
        blockAlign: view.getUint16(bodyOffset + 12, true),
        bits: view.getUint16(bodyOffset + 14, true),
    };
}

function validateFormat(fmt: FormatChunk): void {
    const supported =
        (fmt.format === FORMAT_PCM && (fmt.bits === 16 || fmt.bits === 24 || fmt.bits === 32)) ||
        (fmt.format === FORMAT_FLOAT && (fmt.bits === 32 || fmt.bits === 64));
    if (!supported) {
        throw new Error(`Unsupported WAV encoding: format ${fmt.format} with ${fmt.bits} bits per sample.`);
    }
    if (fmt.channels < 1) {
        throw new Error('WAV declares zero channels.');
    }
    if (fmt.sampleRate < 1) {
        throw new Error('WAV declares a zero sample rate.');
    }
    if (fmt.blockAlign !== (fmt.channels * fmt.bits) / 8) {
        throw new Error(
            `WAV block align ${fmt.blockAlign} does not match ${fmt.channels} channels of ${fmt.bits} bits.`
        );
    }
}

function readSample(view: DataView, offset: number, fmt: FormatChunk): number {
    if (fmt.format === FORMAT_FLOAT) {
        return fmt.bits === 32 ? view.getFloat32(offset, true) : view.getFloat64(offset, true);
    }
    if (fmt.bits === 16) {
        return view.getInt16(offset, true) / 32768;
    }
    if (fmt.bits === 24) {
        const raw = view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getUint8(offset + 2) << 16);
        return (raw & 0x800000 ? raw - 0x1000000 : raw) / 8388608;
    }
    return view.getInt32(offset, true) / 2147483648;
}

export function readWav(bytes: Uint8Array): WavData {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 12 || tag(view, 0) !== 'RIFF' || tag(view, 8) !== 'WAVE') {
        throw new Error('Not a RIFF/WAVE file.');
    }
    let fmt: FormatChunk | null = null;
    let dataOffset = -1;
    let dataSize = 0;
    let position = 12;
    while (position + 8 <= bytes.byteLength) {
        const id = tag(view, position);
        const size = view.getUint32(position + 4, true);
        const body = position + 8;
        if (body + size > bytes.byteLength) {
            throw new Error(`WAV chunk "${id}" extends beyond the end of the file.`);
        }
        if (id === 'fmt ') {
            fmt = parseFormat(view, body, size);
        } else if (id === 'data') {
            dataOffset = body;
            dataSize = size;
        }
        // Chunks are word aligned: an odd size is followed by one pad byte.
        position = body + size + (size & 1);
    }
    if (fmt === null) {
        throw new Error('WAV has no fmt chunk.');
    }
    if (dataOffset < 0) {
        throw new Error('WAV has no data chunk.');
    }
    validateFormat(fmt);
    if (dataSize % fmt.blockAlign !== 0) {
        throw new Error(`WAV data size ${dataSize} is not a whole number of ${fmt.blockAlign}-byte frames.`);
    }
    const length = dataSize / fmt.blockAlign;
    const bytesPerSample = fmt.bits / 8;
    const channels = Array.from({ length: fmt.channels }, () => new Float32Array(length));
    for (let frame = 0; frame < length; frame++) {
        for (let channel = 0; channel < fmt.channels; channel++) {
            const offset = dataOffset + frame * fmt.blockAlign + channel * bytesPerSample;
            channels[channel]![frame] = readSample(view, offset, fmt);
        }
    }
    return { sampleRate: fmt.sampleRate, channels, length };
}

export type WavSampleFormat = 'pcm16' | 'pcm24' | 'float32';

export type WriteWavInput = {
    sampleRate: number;
    channels: readonly Float32Array[];
    format: WavSampleFormat;
    /** Write a WAVE_FORMAT_EXTENSIBLE header instead of the plain one. */
    extensible?: boolean;
    /** Extra chunks placed before `data`, to exercise chunk skipping. */
    extraChunks?: readonly { id: string; data: Uint8Array }[];
};

const BITS: Record<WavSampleFormat, number> = { pcm16: 16, pcm24: 24, float32: 32 };

function writeTag(view: DataView, offset: number, text: string): void {
    for (let index = 0; index < 4; index++) {
        view.setUint8(offset + index, text.charCodeAt(index));
    }
}

function writeSample(view: DataView, offset: number, value: number, format: WavSampleFormat): void {
    if (format === 'float32') {
        view.setFloat32(offset, value, true);
        return;
    }
    if (format === 'pcm16') {
        view.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true);
        return;
    }
    const raw = Math.max(-8388608, Math.min(8388607, Math.round(value * 8388608))) & 0xffffff;
    view.setUint8(offset, raw & 0xff);
    view.setUint8(offset + 1, (raw >> 8) & 0xff);
    view.setUint8(offset + 2, (raw >> 16) & 0xff);
}

export function writeWav(input: WriteWavInput): Uint8Array {
    const channelCount = input.channels.length;
    const length = input.channels[0]?.length ?? 0;
    const bits = BITS[input.format];
    const blockAlign = (channelCount * bits) / 8;
    const fmtSize = input.extensible === true ? 40 : 16;
    const extras = input.extraChunks ?? [];
    const extraBytes = extras.reduce((sum, chunk) => sum + 8 + chunk.data.length + (chunk.data.length & 1), 0);
    const dataSize = length * blockAlign;
    const total = 12 + 8 + fmtSize + extraBytes + 8 + dataSize + (dataSize & 1);
    const bytes = new Uint8Array(total);
    const view = new DataView(bytes.buffer);
    writeTag(view, 0, 'RIFF');
    view.setUint32(4, total - 8, true);
    writeTag(view, 8, 'WAVE');
    writeTag(view, 12, 'fmt ');
    view.setUint32(16, fmtSize, true);
    const code = input.format === 'float32' ? FORMAT_FLOAT : FORMAT_PCM;
    view.setUint16(20, input.extensible === true ? FORMAT_EXTENSIBLE : code, true);
    view.setUint16(22, channelCount, true);
    view.setUint32(24, input.sampleRate, true);
    view.setUint32(28, input.sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bits, true);
    if (input.extensible === true) {
        view.setUint16(36, 22, true);
        view.setUint16(38, bits, true);
        view.setUint32(40, 0, true);
        // Sub-format GUID: the format code followed by the fixed KSDATAFORMAT tail.
        view.setUint16(44, code, true);
        const tail = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
        for (const [index, value] of tail.entries()) {
            view.setUint8(46 + index, value);
        }
    }
    let position = 20 + fmtSize;
    for (const chunk of extras) {
        writeTag(view, position, chunk.id);
        view.setUint32(position + 4, chunk.data.length, true);
        bytes.set(chunk.data, position + 8);
        position += 8 + chunk.data.length + (chunk.data.length & 1);
    }
    writeTag(view, position, 'data');
    view.setUint32(position + 4, dataSize, true);
    const dataStart = position + 8;
    for (let frame = 0; frame < length; frame++) {
        for (let channel = 0; channel < channelCount; channel++) {
            const offset = dataStart + frame * blockAlign + (channel * bits) / 8;
            writeSample(view, offset, input.channels[channel]![frame]!, input.format);
        }
    }
    return bytes;
}
