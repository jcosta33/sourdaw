export const FLOAT32_WAV_HEADER_BYTES = 58;
export const WAV_MAX_CHANNELS = 32;
export const WAV_RIFF_TAG = 0x46464952; // 'RIFF' LE
export const WAV_WAVE_TAG = 0x45564157; // 'WAVE' LE
export const WAV_FMT_TAG = 0x20746d66; // 'fmt ' LE
export const WAV_FACT_TAG = 0x74636166; // 'fact' LE
export const WAV_DATA_TAG = 0x61746164; // 'data' LE
export const WAVE_FORMAT_IEEE_FLOAT = 3;

export type Float32WavHeader = {
    sampleRate: number;
    numberOfChannels: number;
    length: number;
    dataSize: number;
};

type ParsedFmt = {
    sampleRate: number;
    numberOfChannels: number;
    blockAlign: number;
};

type HeaderParserState =
    | { kind: 'riff' }
    | { kind: 'chunk-header' }
    | { kind: 'chunk-body'; id: number; remaining: number; padByte: number }
    | { kind: 'data'; header: Float32WavHeader; blockAlign: number; remaining: number };

function parseFmtChunk(bytes: Uint8Array): ParsedFmt {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const audioFormat = view.getUint16(0, true);
    const numberOfChannels = view.getUint16(2, true);
    const sampleRate = view.getUint32(4, true);
    const byteRate = view.getUint32(8, true);
    const blockAlign = view.getUint16(12, true);
    const bitsPerSample = view.getUint16(14, true);
    if (audioFormat !== WAVE_FORMAT_IEEE_FLOAT) {
        throw new Error(`Unsupported WAV audio format: ${String(audioFormat)}; expected IEEE Float32 (3)`);
    }
    if (bitsPerSample !== 32) {
        throw new Error(`Unsupported WAV bit depth: ${String(bitsPerSample)}; expected 32`);
    }
    if (numberOfChannels < 1 || numberOfChannels > WAV_MAX_CHANNELS) {
        throw new Error(`Unsupported WAV channel count: ${String(numberOfChannels)}`);
    }
    if (sampleRate === 0) {
        throw new Error('Invalid WAV sample rate: 0');
    }
    const expectedBlockAlign = numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    if (blockAlign !== expectedBlockAlign) {
        throw new Error(`Invalid WAV blockAlign: ${String(blockAlign)}; expected ${String(expectedBlockAlign)}`);
    }
    if (byteRate !== sampleRate * blockAlign) {
        throw new Error(`Invalid WAV byteRate: ${String(byteRate)}; expected ${String(sampleRate * blockAlign)}`);
    }
    if (bytes.byteLength === 18 && view.getUint16(16, true) !== 0) {
        throw new Error(`Unsupported WAV fmt extension size: ${String(view.getUint16(16, true))}`);
    }
    return { sampleRate, numberOfChannels, blockAlign };
}

export class WavHeaderReader {
    private state: HeaderParserState = { kind: 'riff' };
    private pending = new Uint8Array(0);
    private pendingLength = 0;
    private fmt: ParsedFmt | null = null;
    private fmtScratch: Uint8Array | null = null;
    private fmtWritten = 0;
    private riffEndOffset: number | null = null;
    private bytesConsumed = 0;

    get dataState(): { header: Float32WavHeader; blockAlign: number; remaining: number } | null {
        return this.state.kind === 'data' ? this.state : null;
    }

    private ensurePendingCapacity(needed: number): void {
        if (this.pending.byteLength < needed) {
            const next = new Uint8Array(needed);
            next.set(this.pending.subarray(0, this.pendingLength));
            this.pending = next;
        }
    }

    consume(bytes: Uint8Array, offset: number): number {
        let cursor = offset;
        while (cursor < bytes.byteLength && this.state.kind !== 'data') {
            if (this.state.kind === 'riff') {
                this.ensurePendingCapacity(12);
                const take = Math.min(12 - this.pendingLength, bytes.byteLength - cursor);
                this.pending.set(bytes.subarray(cursor, cursor + take), this.pendingLength);
                this.pendingLength += take;
                cursor += take;
                this.bytesConsumed += take;
                if (this.pendingLength < 12) {
                    continue;
                }
                const view = new DataView(this.pending.buffer, 0, 12);
                if (view.getUint32(0, true) !== WAV_RIFF_TAG || view.getUint32(8, true) !== WAV_WAVE_TAG) {
                    throw new Error('Invalid IEEE Float32 WAV header: expected RIFF/WAVE signature');
                }
                this.riffEndOffset = view.getUint32(4, true) + 8;
                this.pendingLength = 0;
                this.state = { kind: 'chunk-header' };
                continue;
            }

            if (this.state.kind === 'chunk-header') {
                this.ensurePendingCapacity(8);
                const take = Math.min(8 - this.pendingLength, bytes.byteLength - cursor);
                this.pending.set(bytes.subarray(cursor, cursor + take), this.pendingLength);
                this.pendingLength += take;
                cursor += take;
                this.bytesConsumed += take;
                if (this.pendingLength < 8) {
                    continue;
                }
                const view = new DataView(this.pending.buffer, 0, 8);
                const id = view.getUint32(0, true);
                const size = view.getUint32(4, true);
                this.pendingLength = 0;

                if (id === WAV_DATA_TAG) {
                    if (!this.fmt) {
                        throw new Error('Invalid IEEE Float32 WAV: data chunk preceded fmt chunk');
                    }
                    if (size === 0 || size % this.fmt.blockAlign !== 0) {
                        throw new Error(`Invalid IEEE Float32 WAV data chunk size: ${String(size)}`);
                    }
                    if (this.riffEndOffset !== null && this.riffEndOffset !== this.bytesConsumed + size) {
                        throw new Error('Invalid IEEE Float32 WAV: RIFF size does not match data chunk extent');
                    }
                    const header: Float32WavHeader = {
                        sampleRate: this.fmt.sampleRate,
                        numberOfChannels: this.fmt.numberOfChannels,
                        length: size / this.fmt.blockAlign,
                        dataSize: size,
                    };
                    this.state = { kind: 'data', header, blockAlign: this.fmt.blockAlign, remaining: size };
                    continue;
                }

                if (id === WAV_FMT_TAG) {
                    if (this.fmt !== null) {
                        throw new Error('Invalid IEEE Float32 WAV: duplicate fmt chunk');
                    }
                    if (size !== 16 && size !== 18) {
                        throw new Error(`Unsupported IEEE Float32 WAV fmt chunk size: ${String(size)}`);
                    }
                    this.fmtScratch = new Uint8Array(size);
                    this.fmtWritten = 0;
                }

                this.state = { kind: 'chunk-body', id, remaining: size, padByte: size % 2 };
                continue;
            }

            if (this.state.kind === 'chunk-body') {
                if (this.state.remaining > 0) {
                    const take = Math.min(this.state.remaining, bytes.byteLength - cursor);
                    if (this.state.id === WAV_FMT_TAG && this.fmtScratch) {
                        this.fmtScratch.set(bytes.subarray(cursor, cursor + take), this.fmtWritten);
                        this.fmtWritten += take;
                    }
                    this.state.remaining -= take;
                    cursor += take;
                    this.bytesConsumed += take;
                    if (this.state.remaining > 0) {
                        continue;
                    }
                    if (this.state.id === WAV_FMT_TAG && this.fmtScratch) {
                        this.fmt = parseFmtChunk(this.fmtScratch);
                        this.fmtScratch = null;
                    }
                }
                if (this.state.padByte > 0) {
                    const take = Math.min(this.state.padByte, bytes.byteLength - cursor);
                    this.state.padByte -= take;
                    cursor += take;
                    this.bytesConsumed += take;
                    if (this.state.padByte > 0) {
                        continue;
                    }
                }
                this.state = { kind: 'chunk-header' };
            }
        }
        return cursor;
    }

    consumeDataBytes(byteCount: number): void {
        if (this.state.kind !== 'data') {
            throw new Error('WAV decoder is not in the data chunk');
        }
        if (byteCount > this.state.remaining) {
            throw new Error('WAV data exceeded declared data chunk size');
        }
        this.state.remaining -= byteCount;
        this.bytesConsumed += byteCount;
    }

    assertFinished(): Float32WavHeader {
        if (this.state.kind !== 'data') {
            throw new Error('Incomplete IEEE Float32 WAV: missing data chunk');
        }
        if (this.state.remaining !== 0) {
            throw new Error(
                `Incomplete IEEE Float32 WAV: missing ${String(this.state.remaining)} byte(s) of sample data`
            );
        }
        return this.state.header;
    }
}
