const MIN_SAMPLE_RATE = 3000;
const MAX_SAMPLE_RATE = 768000;
const MAX_CHUNKS = 4096;
const MP3_SCAN_LIMIT_BYTES = 65536;

const MPEG1_SAMPLE_RATES = [44100, 48000, 32000] as const;
const MPEG2_SAMPLE_RATES = [22050, 24000, 16000] as const;
const MPEG25_SAMPLE_RATES = [11025, 12000, 8000] as const;

const MPEG1_L1_BITRATES = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0] as const;
const MPEG1_L2_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0] as const;
const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] as const;
const MPEG2_L1_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0] as const;
const MPEG2_L23_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0] as const;

const ADTS_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

function byteAt(bytes: Uint8Array, offset: number): number {
    return bytes[offset] ?? 0;
}

function validateSampleRate(rate: number): number | null {
    if (!Number.isInteger(rate) || rate < MIN_SAMPLE_RATE || rate > MAX_SAMPLE_RATE) {
        return null;
    }
    return rate;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
    if (offset < 0 || offset + text.length > bytes.length) {
        return false;
    }
    for (let i = 0; i < text.length; i++) {
        if (bytes[offset + i] !== text.charCodeAt(i)) {
            return false;
        }
    }
    return true;
}

function readAscii4(bytes: Uint8Array, offset: number): string {
    return String.fromCharCode(
        byteAt(bytes, offset),
        byteAt(bytes, offset + 1),
        byteAt(bytes, offset + 2),
        byteAt(bytes, offset + 3)
    );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
    return (
        ((byteAt(bytes, offset) | (byteAt(bytes, offset + 1) << 8) | (byteAt(bytes, offset + 2) << 16)) +
            byteAt(bytes, offset + 3) * 0x1000000) >>>
        0
    );
}

function readU16BE(bytes: Uint8Array, offset: number): number {
    return ((byteAt(bytes, offset) << 8) | byteAt(bytes, offset + 1)) >>> 0;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
    return (
        (byteAt(bytes, offset) * 0x1000000 +
            ((byteAt(bytes, offset + 1) << 16) | (byteAt(bytes, offset + 2) << 8) | byteAt(bytes, offset + 3))) >>>
        0
    );
}

function readIeeeExtended80(bytes: Uint8Array, offset: number): number | null {
    if (offset + 10 > bytes.length) {
        return null;
    }
    const b0 = byteAt(bytes, offset);
    const b1 = byteAt(bytes, offset + 1);
    const sign = (b0 & 0x80) !== 0 ? -1 : 1;
    const exponent = ((b0 & 0x7f) << 8) | b1;
    const hiMant = readU32BE(bytes, offset + 2);
    const loMant = readU32BE(bytes, offset + 6);
    if (exponent === 0 && hiMant === 0 && loMant === 0) {
        return null;
    }
    if (exponent === 0x7fff) {
        return null;
    }
    const value = sign * (hiMant * 2 ** (exponent - 16383 - 31) + loMant * 2 ** (exponent - 16383 - 63));
    if (!Number.isFinite(value)) {
        return null;
    }
    return validateSampleRate(Math.round(value));
}

function parseWavSampleRate(bytes: Uint8Array): number | null {
    if (bytes.length < 12) {
        return null;
    }
    const isRiff = matchesAscii(bytes, 0, 'RIFF');
    const isRf64 = matchesAscii(bytes, 0, 'RF64');
    if ((!isRiff && !isRf64) || !matchesAscii(bytes, 8, 'WAVE')) {
        return null;
    }

    let offset = 12;
    for (let i = 0; i < MAX_CHUNKS && offset + 8 <= bytes.length; i++) {
        const chunkId = readAscii4(bytes, offset);
        const chunkSize = readU32LE(bytes, offset + 4);
        if (chunkId === 'fmt ') {
            if (chunkSize < 8 || offset + 16 > bytes.length) {
                return null;
            }
            return validateSampleRate(readU32LE(bytes, offset + 12));
        }
        const next = offset + 8 + chunkSize + (chunkSize & 1);
        if (!Number.isSafeInteger(next) || next <= offset) {
            return null;
        }
        offset = next;
    }
    return null;
}

function parseAiffSampleRate(bytes: Uint8Array): number | null {
    if (bytes.length < 12 || !matchesAscii(bytes, 0, 'FORM')) {
        return null;
    }
    if (!matchesAscii(bytes, 8, 'AIFF') && !matchesAscii(bytes, 8, 'AIFC')) {
        return null;
    }

    let offset = 12;
    for (let i = 0; i < MAX_CHUNKS && offset + 8 <= bytes.length; i++) {
        const chunkId = readAscii4(bytes, offset);
        const chunkSize = readU32BE(bytes, offset + 4);
        if (chunkId === 'COMM') {
            if (chunkSize < 18 || offset + 26 > bytes.length) {
                return null;
            }
            return readIeeeExtended80(bytes, offset + 16);
        }
        const next = offset + 8 + chunkSize + (chunkSize & 1);
        if (!Number.isSafeInteger(next) || next <= offset) {
            return null;
        }
        offset = next;
    }
    return null;
}

function parseFlacStreamInfoAt(bytes: Uint8Array, offset: number): number | null {
    if (offset + 42 > bytes.length || !matchesAscii(bytes, offset, 'fLaC')) {
        return null;
    }
    const blockType = byteAt(bytes, offset + 4) & 0x7f;
    const blockLength =
        (byteAt(bytes, offset + 5) << 16) | (byteAt(bytes, offset + 6) << 8) | byteAt(bytes, offset + 7);
    if (blockType !== 0 || blockLength < 34) {
        return null;
    }
    const infoStart = offset + 8;
    const sampleRate =
        (byteAt(bytes, infoStart + 10) << 12) |
        (byteAt(bytes, infoStart + 11) << 4) |
        (byteAt(bytes, infoStart + 12) >> 4);
    return validateSampleRate(sampleRate);
}

function readOggFirstPacketLength(bytes: Uint8Array, segmentCount: number): number {
    let packetLength = 0;
    for (let i = 0; i < segmentCount; i++) {
        const seg = byteAt(bytes, 27 + i);
        packetLength += seg;
        if (seg < 255) {
            break;
        }
    }
    return packetLength;
}

function parseOggSampleRate(bytes: Uint8Array): number | null {
    if (bytes.length < 28 || !matchesAscii(bytes, 0, 'OggS')) {
        return null;
    }
    const segmentCount = byteAt(bytes, 26);
    const payloadOffset = 27 + segmentCount;
    if (payloadOffset > bytes.length) {
        return null;
    }

    const packetLength = readOggFirstPacketLength(bytes, segmentCount);
    const available = Math.min(bytes.length, payloadOffset + packetLength) - payloadOffset;

    if (available >= 16 && bytes[payloadOffset] === 0x01 && matchesAscii(bytes, payloadOffset + 1, 'vorbis')) {
        return validateSampleRate(readU32LE(bytes, payloadOffset + 12));
    }
    if (available >= 8 && matchesAscii(bytes, payloadOffset, 'OpusHead')) {
        return 48000;
    }
    if (available >= 51 && bytes[payloadOffset] === 0x7f && matchesAscii(bytes, payloadOffset + 1, 'FLAC')) {
        return parseFlacStreamInfoAt(bytes, payloadOffset + 9);
    }
    return null;
}

function lookupMpegBitrate(versionBits: number, layerBits: number, bitrateIndex: number): number {
    if (versionBits === 3) {
        if (layerBits === 3) {
            return MPEG1_L1_BITRATES[bitrateIndex] ?? 0;
        }
        if (layerBits === 2) {
            return MPEG1_L2_BITRATES[bitrateIndex] ?? 0;
        }
        return MPEG1_L3_BITRATES[bitrateIndex] ?? 0;
    }
    if (layerBits === 3) {
        return MPEG2_L1_BITRATES[bitrateIndex] ?? 0;
    }
    return MPEG2_L23_BITRATES[bitrateIndex] ?? 0;
}

function lookupMpegSampleRate(versionBits: number, srIndex: number): number {
    if (versionBits === 3) {
        return MPEG1_SAMPLE_RATES[srIndex] ?? 0;
    }
    if (versionBits === 2) {
        return MPEG2_SAMPLE_RATES[srIndex] ?? 0;
    }
    return MPEG25_SAMPLE_RATES[srIndex] ?? 0;
}

function computeMp3FrameLength(input: {
    versionBits: number;
    layerBits: number;
    bitrateKbps: number;
    sampleRate: number;
    padding: number;
}): number {
    const { versionBits, layerBits, bitrateKbps, sampleRate, padding } = input;
    if (layerBits === 3) {
        return Math.floor((12 * bitrateKbps * 1000) / sampleRate + padding) * 4;
    }
    if (layerBits === 2 || versionBits === 3) {
        return Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
    }
    return Math.floor((72 * bitrateKbps * 1000) / sampleRate) + padding;
}

function parseMp3FrameHeader(
    bytes: Uint8Array,
    pos: number
): { sampleRate: number; frameLength: number; sig: number } | null {
    const b0 = byteAt(bytes, pos);
    const b1 = byteAt(bytes, pos + 1);
    const b2 = byteAt(bytes, pos + 2);
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
        return null;
    }

    const versionBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    const bitrateIndex = (b2 >> 4) & 0x0f;
    const srIndex = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;
    if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || srIndex === 3) {
        return null;
    }

    const sampleRate = lookupMpegSampleRate(versionBits, srIndex);
    const bitrateKbps = lookupMpegBitrate(versionBits, layerBits, bitrateIndex);
    if (sampleRate <= 0 || bitrateKbps <= 0) {
        return null;
    }

    const frameLength = computeMp3FrameLength({ versionBits, layerBits, bitrateKbps, sampleRate, padding });
    if (frameLength < 4) {
        return null;
    }

    const sig = ((b1 & 0xfe) << 8) | (b2 & 0x0c);
    return { sampleRate, frameLength, sig };
}

function skipId3v2Header(bytes: Uint8Array): number | null {
    if (!matchesAscii(bytes, 0, 'ID3')) {
        return 0;
    }
    if (bytes.length < 10) {
        return null;
    }
    const s0 = byteAt(bytes, 6);
    const s1 = byteAt(bytes, 7);
    const s2 = byteAt(bytes, 8);
    const s3 = byteAt(bytes, 9);
    if (((s0 | s1 | s2 | s3) & 0x80) !== 0) {
        return null;
    }
    const bodySize = (s0 << 21) | (s1 << 14) | (s2 << 7) | s3;
    const hasFooter = (byteAt(bytes, 5) & 0x10) !== 0;
    const next = 10 + bodySize + (hasFooter ? 10 : 0);
    return next < bytes.length ? next : null;
}

function parseMp3SampleRate(bytes: Uint8Array): number | null {
    const startOffset = skipId3v2Header(bytes);
    if (startOffset === null) {
        return null;
    }

    const limit = Math.min(bytes.length - 4, startOffset + MP3_SCAN_LIMIT_BYTES);
    for (let pos = startOffset; pos <= limit; pos++) {
        const first = parseMp3FrameHeader(bytes, pos);
        if (!first) {
            continue;
        }
        const secondPos = pos + first.frameLength;
        if (secondPos + 4 > bytes.length) {
            continue;
        }
        const second = parseMp3FrameHeader(bytes, secondPos);
        if (!second || second.sig !== first.sig) {
            continue;
        }
        return validateSampleRate(first.sampleRate);
    }
    return null;
}

type BoxHeader = {
    type: string;
    dataStart: number;
    boxEnd: number;
};

function readBoxHeader(bytes: Uint8Array, offset: number, end: number): BoxHeader | null {
    if (offset + 8 > end) {
        return null;
    }
    const size32 = readU32BE(bytes, offset);
    const type = readAscii4(bytes, offset + 4);
    let boxSize: number;
    let headerSize: number;

    if (size32 === 1) {
        if (offset + 16 > end) {
            return null;
        }
        const hi = readU32BE(bytes, offset + 8);
        const lo = readU32BE(bytes, offset + 12);
        boxSize = hi * 0x100000000 + lo;
        headerSize = 16;
    } else if (size32 === 0) {
        boxSize = end - offset;
        headerSize = 8;
    } else {
        boxSize = size32;
        headerSize = 8;
    }

    if (!Number.isSafeInteger(boxSize) || boxSize < headerSize || offset + boxSize > end) {
        return null;
    }
    return { type, dataStart: offset + headerSize, boxEnd: offset + boxSize };
}

function findChildBox(bytes: Uint8Array, start: number, end: number, targetType: string): BoxHeader | null {
    let offset = start;
    for (let i = 0; i < MAX_CHUNKS && offset < end; i++) {
        const box = readBoxHeader(bytes, offset, end);
        if (!box) {
            return null;
        }
        if (box.type === targetType) {
            return box;
        }
        offset = box.boxEnd;
    }
    return null;
}

function readMdhdTimescale(bytes: Uint8Array, box: BoxHeader): number | null {
    const length = box.boxEnd - box.dataStart;
    if (length < 1) {
        return null;
    }
    const version = byteAt(bytes, box.dataStart);
    if (version === 0 && length >= 16) {
        return readU32BE(bytes, box.dataStart + 12);
    }
    if (version === 1 && length >= 24) {
        return readU32BE(bytes, box.dataStart + 20);
    }
    return null;
}

function readStsdAudioInfo(bytes: Uint8Array, stsd: BoxHeader): { isOpus: boolean; sampleRate: number } | null {
    if (stsd.boxEnd - stsd.dataStart < 8) {
        return null;
    }
    const entryCount = readU32BE(bytes, stsd.dataStart + 4);
    if (entryCount < 1) {
        return null;
    }
    const entry = readBoxHeader(bytes, stsd.dataStart + 8, stsd.boxEnd);
    if (!entry) {
        return null;
    }
    if (entry.type === 'Opus') {
        return { isOpus: true, sampleRate: 48000 };
    }
    if (entry.boxEnd - entry.dataStart < 28) {
        return null;
    }
    const fixedRate = readU32BE(bytes, entry.dataStart + 24);
    if (
        entry.boxEnd - entry.dataStart >= 40 &&
        readU16BE(bytes, entry.dataStart + 8) === 2 &&
        fixedRate === 0x00010000
    ) {
        const floatRate = new DataView(bytes.buffer, bytes.byteOffset + entry.dataStart + 32, 8).getFloat64(0, false);
        return { isOpus: false, sampleRate: Number.isFinite(floatRate) ? Math.round(floatRate) : 0 };
    }
    return { isOpus: false, sampleRate: fixedRate >>> 16 };
}

function findStsdAudioInfo(bytes: Uint8Array, mdia: BoxHeader): { isOpus: boolean; sampleRate: number } | null {
    const minf = findChildBox(bytes, mdia.dataStart, mdia.boxEnd, 'minf');
    const stbl = minf ? findChildBox(bytes, minf.dataStart, minf.boxEnd, 'stbl') : null;
    const stsd = stbl ? findChildBox(bytes, stbl.dataStart, stbl.boxEnd, 'stsd') : null;
    return stsd ? readStsdAudioInfo(bytes, stsd) : null;
}

function selectMp4SampleRate(
    timescale: number | null,
    audioInfo: { isOpus: boolean; sampleRate: number } | null
): number | null {
    if (audioInfo?.isOpus) {
        return 48000;
    }
    const stsdRate = audioInfo?.sampleRate ?? 0;
    const useTimescale =
        timescale !== null && (timescale > 65535 || stsdRate === 0 || (stsdRate < 32000 && timescale >= 32000));
    return validateSampleRate(useTimescale ? timescale : stsdRate);
}

function readMp4AudioTrackSampleRate(bytes: Uint8Array, trak: BoxHeader): number | null {
    const mdia = findChildBox(bytes, trak.dataStart, trak.boxEnd, 'mdia');
    if (!mdia) {
        return null;
    }
    const hdlr = findChildBox(bytes, mdia.dataStart, mdia.boxEnd, 'hdlr');
    if (!hdlr || hdlr.boxEnd - hdlr.dataStart < 12 || !matchesAscii(bytes, hdlr.dataStart + 8, 'soun')) {
        return null;
    }

    const mdhd = findChildBox(bytes, mdia.dataStart, mdia.boxEnd, 'mdhd');
    const timescale = mdhd ? readMdhdTimescale(bytes, mdhd) : null;
    return selectMp4SampleRate(timescale, findStsdAudioInfo(bytes, mdia));
}

function parseMp4SampleRate(bytes: Uint8Array): number | null {
    if (bytes.length < 12 || !matchesAscii(bytes, 4, 'ftyp')) {
        return null;
    }
    const moov = findChildBox(bytes, 0, bytes.length, 'moov');
    if (!moov) {
        return null;
    }

    let offset = moov.dataStart;
    for (let i = 0; i < MAX_CHUNKS && offset < moov.boxEnd; i++) {
        const box = readBoxHeader(bytes, offset, moov.boxEnd);
        if (!box) {
            return null;
        }
        offset = box.boxEnd;
        if (box.type !== 'trak') {
            continue;
        }
        const rate = readMp4AudioTrackSampleRate(bytes, box);
        if (rate !== null) {
            return rate;
        }
    }
    return null;
}

function parseAdtsAacSampleRate(bytes: Uint8Array): number | null {
    if (bytes.length < 7) {
        return null;
    }
    if (bytes[0] !== 0xff || (byteAt(bytes, 1) & 0xf6) !== 0xf0) {
        return null;
    }
    const sfIndex = (byteAt(bytes, 2) >> 2) & 0x0f;
    const sampleRate = ADTS_SAMPLE_RATES[sfIndex];
    if (sampleRate === undefined) {
        return null;
    }
    const headerSize = (byteAt(bytes, 1) & 0x01) === 1 ? 7 : 9;
    const frameLength = ((byteAt(bytes, 3) & 0x03) << 11) | (byteAt(bytes, 4) << 3) | ((byteAt(bytes, 5) >> 5) & 0x07);
    if (frameLength < headerSize) {
        return null;
    }
    if (frameLength + 2 <= bytes.length) {
        if (bytes[frameLength] !== 0xff || (byteAt(bytes, frameLength + 1) & 0xf6) !== 0xf0) {
            return null;
        }
    }
    return validateSampleRate(sampleRate);
}

function parseId3TaggedSampleRate(bytes: Uint8Array): number | null {
    const afterId3 = skipId3v2Header(bytes);
    if (afterId3 === null) {
        return null;
    }
    if (matchesAscii(bytes, afterId3, 'fLaC')) {
        return parseFlacStreamInfoAt(bytes, afterId3);
    }
    return parseMp3SampleRate(bytes);
}

/**
 * Parse the native sample rate from untrusted audio container bytes.
 * Returns an integer in [3000, 768000], or `null` if unknown or malformed.
 */
export function readAudioContainerSampleRate(bytes: Uint8Array): number | null {
    if (bytes.length < 4) {
        return null;
    }

    if (matchesAscii(bytes, 0, 'RIFF') || matchesAscii(bytes, 0, 'RF64')) {
        return parseWavSampleRate(bytes);
    }
    if (matchesAscii(bytes, 0, 'FORM')) {
        return parseAiffSampleRate(bytes);
    }
    if (matchesAscii(bytes, 0, 'fLaC')) {
        return parseFlacStreamInfoAt(bytes, 0);
    }
    if (matchesAscii(bytes, 0, 'OggS')) {
        return parseOggSampleRate(bytes);
    }
    if (bytes.length >= 8 && matchesAscii(bytes, 4, 'ftyp')) {
        return parseMp4SampleRate(bytes);
    }
    if (matchesAscii(bytes, 0, 'ID3')) {
        return parseId3TaggedSampleRate(bytes);
    }

    const adts = parseAdtsAacSampleRate(bytes);
    if (adts !== null) {
        return adts;
    }
    return parseMp3SampleRate(bytes);
}
