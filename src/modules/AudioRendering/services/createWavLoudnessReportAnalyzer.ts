import { createIntegratedLoudnessAccumulator } from '#/utils/audioMetering/measureIntegratedLoudness';
import { createMaxWindowedLoudnessAccumulator } from '#/utils/audioMetering/measureMaxWindowedLoudness';
import { createTruePeakAccumulator } from '#/utils/audioMetering/measureTruePeak';

import { type LoudnessReading, type WavLoudnessReport } from '../models/ExportLoudnessReport';

type WavShape = WavLoudnessReport['wav'];
type AudioShape = Omit<WavShape, 'frames' | 'bytes' | 'md5'>;
type Digest = { update: (bytes: Uint8Array) => void; digest: () => Uint8Array };
/** Byte-incremental walk of the RIFF chunks that precede the `data` body. */
type ChunkWalk = {
    /** The one fixed-size record being collected: RIFF header, chunk header, `fmt ` or `fact` body. */
    scratch: Uint8Array;
    collecting: 'riff' | 'chunk' | 'fmt' | 'fact';
    needed: number;
    used: number;
    /** Bytes of an unread chunk, pad included, still to pass over. */
    skipping: number;
    position: number;
    riffSize: number;
    shape?: AudioShape;
    factFrames?: number;
};
const text = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const available = (value: number, unit: 'LUFS' | 'dBTP'): LoudnessReading => ({ value, unit });
const unavailable = (
    reason: 'empty' | 'short-window' | 'silence' | 'below-gate',
    unit: 'LUFS' | 'dBTP'
): LoudnessReading => ({ unavailable: reason, unit });

function readSampleRate(value: number): WavShape['sampleRate'] {
    if (value === 44100 || value === 48000 || value === 88200 || value === 96000) {
        return value;
    }
    throw new Error('Unsupported WAV report shape.');
}

function readBitDepth(value: number): WavShape['bitDepth'] {
    if (value === 16 || value === 24 || value === 32) {
        return value;
    }
    throw new Error('Unsupported WAV report shape.');
}

function validateEncoding(fmtSize: number, encoding: number, depth: number): void {
    if (
        (fmtSize !== 16 && fmtSize !== 18) ||
        (encoding !== 1 && encoding !== 3) ||
        (encoding === 1 && (fmtSize !== 16 || (depth !== 16 && depth !== 24))) ||
        (encoding === 3 && (fmtSize !== 18 || depth !== 32))
    ) {
        throw new Error('Unsupported WAV report shape.');
    }
}

function parseFormat(body: Uint8Array, fmtSize: number): AudioShape {
    const view = new DataView(body.buffer);
    const encoding = view.getUint16(0, true);
    const count = view.getUint16(2, true);
    const sampleRate = readSampleRate(view.getUint32(4, true));
    const bitDepth = readBitDepth(view.getUint16(14, true));
    validateEncoding(fmtSize, encoding, bitDepth);
    if (
        (count !== 1 && count !== 2) ||
        view.getUint16(12, true) !== (count * bitDepth) / 8 ||
        view.getUint32(8, true) !== (sampleRate * count * bitDepth) / 8
    ) {
        throw new Error('Unsupported WAV report shape.');
    }
    if (fmtSize === 18 && view.getUint16(16, true) !== 0) {
        throw new Error('Malformed WAV extension.');
    }
    return { encoding: encoding === 1 ? 'PCM' : 'IEEE_FLOAT', channels: count, sampleRate, bitDepth };
}

function createAudioState(shape: AudioShape, dataLength: number, relativeGatePower?: number) {
    const sample = new Uint8Array(4);
    const sampleView = new DataView(sample.buffer);
    const channels = Array.from({ length: shape.channels }, () => new Float32Array(4096));
    const integrated = createIntegratedLoudnessAccumulator({
        numberOfChannels: shape.channels,
        sampleRate: shape.sampleRate,
        relativeGatePower,
    });
    let windows: ReturnType<typeof createMaxWindowedLoudnessAccumulator> | undefined;
    let truePeak: ReturnType<typeof createTruePeakAccumulator> | undefined;
    if (relativeGatePower !== undefined) {
        windows = createMaxWindowedLoudnessAccumulator({
            numberOfChannels: shape.channels,
            sampleRate: shape.sampleRate,
        });
        truePeak = createTruePeakAccumulator(shape.channels);
    }
    return {
        shape,
        dataLength,
        dataBytes: 0,
        sample,
        sampleView,
        sampleUsed: 0,
        channelIndex: 0,
        blockUsed: 0,
        channels,
        integrated,
        windows,
        truePeak,
    };
}

type AudioState = ReturnType<typeof createAudioState>;

function collect(walk: ChunkWalk, record: ChunkWalk['collecting'], length: number): void {
    walk.collecting = record;
    walk.needed = length;
}

function readRiffHeader(walk: ChunkWalk): void {
    if (text(walk.scratch, 0, 4) !== 'RIFF' || text(walk.scratch, 8, 12) !== 'WAVE') {
        throw new Error('Malformed WAV report input.');
    }
    walk.riffSize = new DataView(walk.scratch.buffer).getUint32(4, true);
    collect(walk, 'chunk', 8);
}

/** Checks the sizes the `data` chunk header commits the whole file to. */
function startData(walk: ChunkWalk, dataLength: number, relativeGatePower?: number): AudioState {
    const { shape } = walk;
    if (!shape) {
        throw new Error('Missing WAV fmt chunk.');
    }
    const frameBytes = (shape.channels * shape.bitDepth) / 8;
    const fileLength = walk.position + dataLength + (dataLength % 2);
    if (walk.riffSize !== fileLength - 8 || dataLength % frameBytes !== 0) {
        throw new Error('Invalid WAV data length.');
    }
    if (walk.factFrames !== undefined && walk.factFrames !== dataLength / frameBytes) {
        throw new Error('WAV fact chunk disagrees with its data.');
    }
    return createAudioState(shape, dataLength, relativeGatePower);
}

function readChunkHeader(walk: ChunkWalk, relativeGatePower?: number): AudioState | undefined {
    const id = text(walk.scratch, 0, 4);
    const size = new DataView(walk.scratch.buffer).getUint32(4, true);
    if (id === 'data') {
        return startData(walk, size, relativeGatePower);
    }
    if (id === 'fmt ') {
        if (walk.shape) {
            throw new Error('Duplicate WAV fmt chunk.');
        }
        if (size !== 16 && size !== 18) {
            throw new Error('Unsupported WAV report shape.');
        }
        collect(walk, 'fmt', size);
    } else if (id === 'fact') {
        if (size !== 4 || walk.factFrames !== undefined) {
            throw new Error('Malformed WAV fact chunk.');
        }
        collect(walk, 'fact', size);
    } else {
        walk.skipping = size + (size % 2);
    }
    return undefined;
}

function readHeaderByte(walk: ChunkWalk, byte: number, relativeGatePower?: number): AudioState | undefined {
    walk.position++;
    if (walk.skipping > 0) {
        walk.skipping--;
        return undefined;
    }
    walk.scratch[walk.used++] = byte;
    if (walk.used < walk.needed) {
        return undefined;
    }
    walk.used = 0;
    switch (walk.collecting) {
        case 'riff':
            readRiffHeader(walk);
            return undefined;
        case 'chunk':
            return readChunkHeader(walk, relativeGatePower);
        case 'fmt':
            walk.shape = parseFormat(walk.scratch, walk.needed);
            break;
        case 'fact':
            walk.factFrames = new DataView(walk.scratch.buffer).getUint32(0, true);
            break;
    }
    collect(walk, 'chunk', 8);
    return undefined;
}

function flushAudio(audio: AudioState): void {
    if (audio.blockUsed === 0) {
        return;
    }
    const block = audio.channels.map((channel) => channel.subarray(0, audio.blockUsed));
    audio.integrated.push(block);
    audio.windows?.push(block);
    audio.truePeak?.push(block);
    audio.blockUsed = 0;
}

function decodeSample(audio: AudioState): number {
    if (audio.shape.bitDepth === 16) {
        return audio.sampleView.getInt16(0, true) / 32768;
    }
    if (audio.shape.bitDepth === 24) {
        const raw = audio.sample[0]! | (audio.sample[1]! << 8) | (audio.sample[2]! << 16);
        return (raw >= 0x800000 ? raw - 0x1000000 : raw) / 8388608;
    }
    return audio.sampleView.getFloat32(0, true);
}

function readDataByte(audio: AudioState, byte: number): void {
    if (++audio.dataBytes > audio.dataLength) {
        // Only the pad byte of an odd-sized body may follow it.
        if (audio.dataBytes > audio.dataLength + (audio.dataLength % 2)) {
            throw new Error('WAV carries trailing bytes.');
        }
        return;
    }
    audio.sample[audio.sampleUsed++] = byte;
    if (audio.sampleUsed < audio.shape.bitDepth / 8) {
        return;
    }
    const value = decodeSample(audio);
    if (!Number.isFinite(value)) {
        throw new TypeError('WAV report input has nonfinite audio.');
    }
    audio.channels[audio.channelIndex]![audio.blockUsed] = value;
    audio.sampleUsed = 0;
    audio.channelIndex++;
    if (audio.channelIndex === audio.shape.channels) {
        audio.channelIndex = 0;
        audio.blockUsed++;
        if (audio.blockUsed === 4096) {
            flushAudio(audio);
        }
    }
}

function windowReading(value: number | null, frames: number, windowFrames: number): LoudnessReading {
    if (value !== null) {
        return available(value, 'LUFS');
    }
    if (frames < windowFrames) {
        return unavailable(frames === 0 ? 'empty' : 'short-window', 'LUFS');
    }
    return unavailable('silence', 'LUFS');
}

function integratedReading(lufs: number | null, frames: number, sampleRate: number, peak?: number): LoudnessReading {
    if (lufs !== null) {
        return available(lufs, 'LUFS');
    }
    if (frames < Math.round(0.4 * sampleRate)) {
        return unavailable(frames === 0 ? 'empty' : 'short-window', 'LUFS');
    }
    return unavailable(peak === 0 ? 'silence' : 'below-gate', 'LUFS');
}

function finishAudio(audio: AudioState, byteCount: number, md5: Digest) {
    flushAudio(audio);
    const { shape } = audio;
    const frames = audio.dataLength / ((shape.channels * shape.bitDepth) / 8);
    const identity: WavShape = { ...shape, frames, bytes: byteCount, md5: hex(md5.digest()) };
    const gate = audio.integrated.relativeGatePower();
    const lufs = audio.integrated.integratedLufs();
    let readings: readonly [number | null, number | null] = [null, null];
    if (audio.windows) {
        readings = audio.windows.finish();
    }
    const [momentary, shortTerm] = readings;
    const peak = audio.truePeak?.finish();
    let truePeakReading: LoudnessReading;
    if (peak === undefined || peak === 0) {
        truePeakReading = unavailable(frames === 0 ? 'empty' : 'silence', 'dBTP');
    } else {
        truePeakReading = available(20 * Math.log10(peak), 'dBTP');
    }
    return {
        wav: identity,
        relativeGatePower: gate,
        integrated: integratedReading(lufs, frames, shape.sampleRate, peak),
        maxMomentary: windowReading(momentary, frames, Math.round(0.4 * shape.sampleRate)),
        maxShortTerm: windowReading(shortTerm, frames, Math.round(3 * shape.sampleRate)),
        truePeak: truePeakReading,
    };
}

/** Consumes exact emitted RIFF bytes synchronously, before its caller acknowledges a writer block. */
export function createWavLoudnessReportAnalyzer(md5: Digest, relativeGatePower?: number) {
    const walk: ChunkWalk = {
        scratch: new Uint8Array(18),
        collecting: 'riff',
        needed: 12,
        used: 0,
        skipping: 0,
        position: 0,
        riffSize: 0,
    };
    let audio: AudioState | undefined;
    let byteCount = 0;
    return {
        write(bytes: Uint8Array) {
            if (byteCount + bytes.length > 0xffffffff + 8) {
                throw new Error('WAV report exceeds RIFF32.');
            }
            md5.update(bytes);
            byteCount += bytes.length;
            for (const byte of bytes) {
                if (audio) {
                    readDataByte(audio, byte);
                } else {
                    audio = readHeaderByte(walk, byte, relativeGatePower);
                }
            }
        },
        finish() {
            if (!audio || byteCount !== walk.riffSize + 8 || audio.sampleUsed || audio.channelIndex) {
                throw new Error('Incomplete WAV report input.');
            }
            return finishAudio(audio, byteCount, md5);
        },
    };
}
