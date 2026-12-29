import {
    closeSync,
    constants,
    fstatSync,
    openSync,
    readSync,
} from 'node:fs';
import { inflateSync } from 'node:zlib';

type OwnerInflateResult = { buffer: Buffer; engine: { bytesWritten: number } };

declare module 'node:zlib' {
    function inflateSync(buffer: Buffer, options: { info: true; maxOutputLength: number }): OwnerInflateResult;
}

export type DecodedRgbaPng = {
    height: number;
    pixels: Buffer;
    width: number;
};

export const OWNER_ICON_BACKGROUND_TOP = [38, 34, 30] as const;
export const OWNER_ICON_BACKGROUND_BOTTOM = [8, 7, 6] as const;
export const OWNER_ICON_BACKGROUND_SHA256 = '24ba0fb398972444d87c8f6149eabea7b3892ce74e6ceb89613e93b8de267226';
export const OWNER_ICON_ICNS_MAGIC = Buffer.from('icns', 'ascii');
const OWNER_ICON_LEGACY_ARGB_MAGIC = Buffer.from('ARGB', 'ascii');
export const OWNER_ICON_PARTIAL_EDGE_SHA256 = '535d1891e5f8f10e1a2201f463f5bd8aabd0a855d71cdd3ed4986504b2dafea3';
export const OWNER_ICON_PNG_FILE_BYTE_LIMIT = 2 * 1024 * 1024;
const OWNER_ICON_PNG_IDAT_BYTE_LIMIT = 1024 * 1024;
const OWNER_ICON_PNG_PIXEL_BYTE_LIMIT = 5 * 1024 * 1024;
export const OWNER_ICON_CONTAINER_BYTE_LIMIT = 4 * 1024 * 1024;
export const OWNER_ICON_REQUIRED_ICNS_FRAMES = [
    'ic04',
    'ic05',
    'ic07',
    'ic08',
    'ic09',
    'ic10',
    'ic11',
    'ic12',
    'ic13',
    'ic14',
] as const;
export const OWNER_ICON_REQUIRED_ICO_SIZES = [16, 24, 32, 48, 64, 256] as const;
export const OWNER_ICON_ICNS_FRAME_SIZES: Readonly<Record<(typeof OWNER_ICON_REQUIRED_ICNS_FRAMES)[number], number>> = {
    ic04: 16,
    ic05: 32,
    ic07: 128,
    ic08: 256,
    ic09: 512,
    ic10: 1024,
    ic11: 32,
    ic12: 64,
    ic13: 256,
    ic14: 512,
};
export const OWNER_ICON_ICNS_PIXEL_SHA256: Readonly<Record<(typeof OWNER_ICON_REQUIRED_ICNS_FRAMES)[number], string>> = {
    ic04: 'beda916de38c12fc078f9745250b5bc013a854dff7a1abb1177e7700baa54565',
    ic05: 'e15e623926793edbe99cc8f220470987fb2bb291aa553df7d35922112819b6b9',
    ic07: '13ee69d1a290dba3daa026195476f24e18dd05e5dcaeb4d8d852bd7121317e89',
    ic08: '110e5bb558dd0bf6a90c0ad7ec86eecccfe06fecaad4915067f2ebfd8b8256bc',
    ic09: '1d06859c7994d63c3ca5704d7d5e0bc8db34e5641e6db6d2509328988b3c25cd',
    ic10: 'e8a15cac83775f912389016a76174cd6e6a17543e8297147304faa00e175ba01',
    ic11: 'e15e623926793edbe99cc8f220470987fb2bb291aa553df7d35922112819b6b9',
    ic12: '1fd5a8487ed52098cd2a4b089529ccc08801cd724841976a239d4753bbb85cbc',
    ic13: '110e5bb558dd0bf6a90c0ad7ec86eecccfe06fecaad4915067f2ebfd8b8256bc',
    ic14: '1d06859c7994d63c3ca5704d7d5e0bc8db34e5641e6db6d2509328988b3c25cd',
};
export const OWNER_ICON_ICO_PIXEL_SHA256: Readonly<Record<number, string>> = {
    16: 'beda916de38c12fc078f9745250b5bc013a854dff7a1abb1177e7700baa54565',
    24: 'c25836e9b0507fde1f30433577ace4272c6d66ad152c9d4d207308c6bf74f08b',
    32: 'e15e623926793edbe99cc8f220470987fb2bb291aa553df7d35922112819b6b9',
    48: '9a793fb6f9a3bdb951ce0d1ce2782d8bd6bc49e8e6a0faf709731a7d300c1ee8',
    64: '1fd5a8487ed52098cd2a4b089529ccc08801cd724841976a239d4753bbb85cbc',
    256: '110e5bb558dd0bf6a90c0ad7ec86eecccfe06fecaad4915067f2ebfd8b8256bc',
};

function paethPredictor(left: number, above: number, upperLeft: number): number {
    const prediction = left + above - upperLeft;
    const leftDistance = Math.abs(prediction - left);
    const aboveDistance = Math.abs(prediction - above);
    const upperLeftDistance = Math.abs(prediction - upperLeft);
    if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) {
        return left;
    }
    return aboveDistance <= upperLeftDistance ? above : upperLeft;
}

function pngFilterPredictor(filter: number, left: number, above: number, upperLeft: number): number {
    if (filter === 1) {
        return left;
    }
    if (filter === 2) {
        return above;
    }
    if (filter === 3) {
        return Math.floor((left + above) / 2);
    }
    if (filter === 4) {
        return paethPredictor(left, above, upperLeft);
    }
    return 0;
}

function ownerPngCrc32(value: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of value) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit += 1) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

export function ownerIcnsFrameKey(type: Buffer): string {
    return type.toString('hex');
}

function isOwnerPngChunkType(type: Buffer): boolean {
    return type.every((byte) => (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122));
}

export function readBoundedOwnerAsset(path: string, label: string, byteLimit: number): Buffer {
    const descriptor = openSync(path, constants.O_RDONLY);
    try {
        const size = fstatSync(descriptor).size;
        if (!Number.isSafeInteger(size) || size > byteLimit) {
            throw new Error(`owner visual asset ${label} exceeds ${byteLimit}-byte limit`);
        }
        const data = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
            const bytesRead = readSync(descriptor, data, offset, size - offset, offset);
            if (bytesRead === 0) {
                throw new Error(`owner visual asset ${label} changed while being read`);
            }
            offset += bytesRead;
        }
        const overflow = Buffer.alloc(1);
        if (readSync(descriptor, overflow, 0, 1, size) !== 0) {
            throw new Error(`owner visual asset ${label} changed while being read`);
        }
        return data;
    } finally {
        closeSync(descriptor);
    }
}

type OwnerPngChunk = {
    end: number;
    length: number;
    payload: Buffer;
    type: string;
    typeBytes: Buffer;
};

type OwnerPngChunkReader = {
    chunkIndex: number;
    header: Buffer | undefined;
    imageData: Buffer[];
    imageDataBytes: number;
    imageDataEnded: boolean;
    imageDataStarted: boolean;
    ended: boolean;
    offset: number;
};

function readOwnerPngChunk(data: Buffer, label: string, offset: number): OwnerPngChunk {
    if (offset + 12 > data.length) {
        throw new Error(`owner visual asset ${label} PNG is truncated`);
    }
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > data.length) {
        throw new Error(`owner visual asset ${label} PNG chunk is truncated`);
    }
    const typeBytes = data.subarray(offset + 4, offset + 8);
    if (!isOwnerPngChunkType(typeBytes)) {
        throw new Error(`owner visual asset ${label} PNG chunk type is invalid`);
    }
    const type = typeBytes.toString('ascii');
    const payload = data.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = data.readUInt32BE(offset + 8 + length);
    const actualCrc = ownerPngCrc32(data.subarray(offset + 4, offset + 8 + length));
    if (actualCrc !== expectedCrc) {
        throw new Error(`owner visual asset ${label} PNG ${type} CRC is invalid`);
    }
    return { end, length, payload, type, typeBytes };
}

function applyOwnerPngHeaderChunk(chunk: OwnerPngChunk, reader: OwnerPngChunkReader, label: string): void {
    if (reader.chunkIndex !== 0 || reader.header !== undefined || chunk.length !== 13) {
        throw new Error(`owner visual asset ${label} PNG has an invalid header`);
    }
    reader.header = chunk.payload;
}

function applyOwnerPngImageDataChunk(chunk: OwnerPngChunk, reader: OwnerPngChunkReader, label: string): void {
    if (reader.header === undefined) {
        throw new Error(`owner visual asset ${label} PNG IDAT must follow IHDR`);
    }
    if (reader.imageDataEnded) {
        throw new Error(`owner visual asset ${label} PNG IDAT chunks must be consecutive`);
    }
    reader.imageDataStarted = true;
    reader.imageDataBytes += chunk.length;
    if (reader.imageDataBytes > OWNER_ICON_PNG_IDAT_BYTE_LIMIT) {
        throw new Error(
            `owner visual asset ${label} PNG IDAT exceeds ${OWNER_ICON_PNG_IDAT_BYTE_LIMIT}-byte limit`
        );
    }
    reader.imageData.push(chunk.payload);
}

function finishOwnerPngChunk(chunk: OwnerPngChunk, reader: OwnerPngChunkReader, label: string): void {
    if (!reader.imageDataStarted) {
        throw new Error(`owner visual asset ${label} PNG IEND must follow IDAT`);
    }
    if (chunk.length !== 0) {
        throw new Error(`owner visual asset ${label} PNG has an invalid IEND chunk`);
    }
    reader.ended = true;
    reader.offset = chunk.end;
}

function applyOwnerPngOtherChunk(chunk: OwnerPngChunk, reader: OwnerPngChunkReader, label: string): void {
    const typeFirstByte = chunk.typeBytes[0];
    if (typeFirstByte === undefined) {
        throw new Error(`owner visual asset ${label} PNG chunk type is truncated`);
    }
    if ((typeFirstByte & 0x20) === 0 && chunk.type !== 'PLTE') {
        throw new Error(`owner visual asset ${label} PNG has unknown critical chunk ${chunk.type}`);
    }
    if (chunk.type === 'PLTE' && reader.imageDataStarted) {
        throw new Error(`owner visual asset ${label} PNG PLTE must precede IDAT`);
    }
    if (reader.imageDataStarted) {
        reader.imageDataEnded = true;
    }
}

function consumeOwnerPngChunk(data: Buffer, reader: OwnerPngChunkReader, label: string): boolean {
    const chunk = readOwnerPngChunk(data, label, reader.offset);
    if (reader.chunkIndex === 0 && chunk.type !== 'IHDR') {
        throw new Error(`owner visual asset ${label} PNG IHDR must be first`);
    }
    switch (chunk.type) {
        case 'IHDR':
            applyOwnerPngHeaderChunk(chunk, reader, label);
            break;
        case 'IDAT':
            applyOwnerPngImageDataChunk(chunk, reader, label);
            break;
        case 'IEND':
            finishOwnerPngChunk(chunk, reader, label);
            return false;
        default:
            applyOwnerPngOtherChunk(chunk, reader, label);
    }
    reader.offset = chunk.end;
    reader.chunkIndex += 1;
    return true;
}

function readOwnerPngChunks(data: Buffer, label: string): OwnerPngChunkReader {
    const reader: OwnerPngChunkReader = {
        chunkIndex: 0,
        header: undefined,
        imageData: [],
        imageDataBytes: 0,
        imageDataEnded: false,
        imageDataStarted: false,
        ended: false,
        offset: 8,
    };
    while (reader.offset < data.length) {
        if (!consumeOwnerPngChunk(data, reader, label)) {
            break;
        }
    }
    return reader;
}

function inspectOwnerPngStructure(
    reader: OwnerPngChunkReader,
    label: string,
    dataLength: number
): { header: Buffer; imageData: Buffer[] } {
    if (
        reader.header === undefined ||
        reader.imageData.length === 0 ||
        !reader.ended ||
        reader.offset !== dataLength
    ) {
        throw new Error(`owner visual asset ${label} PNG structure is incomplete`);
    }
    return { header: reader.header, imageData: reader.imageData };
}

function ownerPngDimensions(header: Buffer, label: string): { height: number; width: number } {
    const width = header.readUInt32BE(0);
    const height = header.readUInt32BE(4);
    if (
        width === 0 ||
        height === 0 ||
        width > 4096 ||
        height > 4096 ||
        header[8] !== 8 ||
        header[9] !== 6 ||
        header[10] !== 0 ||
        header[11] !== 0 ||
        header[12] !== 0
    ) {
        throw new Error(`owner visual asset ${label} PNG must be non-interlaced 8-bit RGBA`);
    }
    return { height, width };
}

function inflateOwnerPngImage(
    imageData: Buffer[],
    label: string,
    width: number,
    height: number
): Buffer {
    const stride = width * 4;
    if (stride * height > OWNER_ICON_PNG_PIXEL_BYTE_LIMIT) {
        throw new Error(`owner visual asset ${label} PNG pixels exceed ${OWNER_ICON_PNG_PIXEL_BYTE_LIMIT}-byte limit`);
    }
    const compressed = Buffer.concat(imageData);
    const inflated = inflateSync(compressed, {
        info: true,
        maxOutputLength: (stride + 1) * height,
    });
    if (inflated.engine.bytesWritten !== compressed.length) {
        throw new Error(`owner visual asset ${label} PNG IDAT contains trailing compressed bytes`);
    }
    const filtered = inflated.buffer;
    if (filtered.length !== (stride + 1) * height) {
        throw new Error(`owner visual asset ${label} PNG pixel data has the wrong length`);
    }
    return filtered;
}

function unfilterOwnerPng(
    filtered: Buffer,
    label: string,
    width: number,
    height: number
): Buffer {
    const stride = width * 4;
    const pixels = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y += 1) {
        const inputRow = y * (stride + 1);
        const outputRow = y * stride;
        const filter = filtered[inputRow];
        if (filter === undefined) {
            throw new Error(`owner visual asset ${label} PNG pixel data is truncated`);
        }
        if (filter > 4) {
            throw new Error(`owner visual asset ${label} PNG uses an invalid row filter`);
        }
        for (let x = 0; x < stride; x += 1) {
            const value = filtered[inputRow + 1 + x];
            if (value === undefined) {
                throw new Error(`owner visual asset ${label} PNG pixel data is truncated`);
            }
            const left = x >= 4 ? pixels[outputRow + x - 4]! : 0;
            const above = y > 0 ? pixels[outputRow - stride + x]! : 0;
            const upperLeft = y > 0 && x >= 4 ? pixels[outputRow - stride + x - 4]! : 0;
            const predictor = pngFilterPredictor(filter, left, above, upperLeft);
            pixels[outputRow + x] = (value + predictor) & 0xff;
        }
    }
    return pixels;
}

export function decodeOwnerRgbaPng(data: Buffer, label: string): DecodedRgbaPng {
    if (data.length > OWNER_ICON_PNG_FILE_BYTE_LIMIT) {
        throw new Error(`owner visual asset ${label} exceeds ${OWNER_ICON_PNG_FILE_BYTE_LIMIT}-byte PNG limit`);
    }
    const signature = Buffer.from('89504e470d0a1a0a', 'hex');
    if (data.length < signature.length || !data.subarray(0, signature.length).equals(signature)) {
        throw new Error(`owner visual asset ${label} is not a PNG`);
    }
    const reader = readOwnerPngChunks(data, label);
    const { header, imageData } = inspectOwnerPngStructure(reader, label, data.length);
    const { height, width } = ownerPngDimensions(header, label);
    const filtered = inflateOwnerPngImage(imageData, label, width, height);
    const pixels = unfilterOwnerPng(filtered, label, width, height);
    return { height, pixels, width };
}

export function rgbaPixel(image: DecodedRgbaPng, x: number, y: number): readonly [number, number, number, number] {
    if (x < 0 || x >= image.width || y < 0 || y >= image.height) {
        throw new Error('owner visual asset pixel coordinate is out of bounds');
    }
    const offset = (y * image.width + x) * 4;
    const red = image.pixels[offset];
    const green = image.pixels[offset + 1];
    const blue = image.pixels[offset + 2];
    const alpha = image.pixels[offset + 3];
    if (red === undefined || green === undefined || blue === undefined || alpha === undefined) {
        throw new Error('owner visual asset pixel data is truncated');
    }
    return [red, green, blue, alpha];
}

export function decodeOwnerLegacyArgb(payload: Buffer, type: 'ic04' | 'ic05', size: number): DecodedRgbaPng {
    if (
        payload.length < OWNER_ICON_LEGACY_ARGB_MAGIC.length ||
        !payload.subarray(0, 4).equals(OWNER_ICON_LEGACY_ARGB_MAGIC)
    ) {
        throw new Error(`owner visual asset build/icons/icon.icns ${type} frame is not ARGB`);
    }
    const pixelCount = size * size;
    const expectedBytes = pixelCount * 4;
    const channels = Buffer.alloc(expectedBytes);
    let input = 4;
    let output = 0;
    while (output < expectedBytes) {
        if (input >= payload.length) {
            throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data is truncated`);
        }
        const code = payload[input];
        if (code === undefined) {
            throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data is truncated`);
        }
        input += 1;
        const count = code < 0x80 ? code + 1 : code - 0x7d;
        if (output + count > expectedBytes) {
            throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data exceeds ${size}x${size}`);
        }
        if (code < 0x80) {
            if (input + count > payload.length) {
                throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data is truncated`);
            }
            payload.copy(channels, output, input, input + count);
            input += count;
        } else {
            if (input >= payload.length) {
                throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data is truncated`);
            }
            const repeatedValue = payload[input];
            if (repeatedValue === undefined) {
                throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data is truncated`);
            }
            channels.fill(repeatedValue, output, output + count);
            input += 1;
        }
        output += count;
    }
    if (input !== payload.length && !(input + 1 === payload.length && payload[input] === 0)) {
        throw new Error(`owner visual asset build/icons/icon.icns ${type} ARGB data has trailing bytes`);
    }
    const pixels = Buffer.alloc(expectedBytes);
    for (let index = 0; index < pixelCount; index += 1) {
        const alpha = channels[index]!;
        const red = channels[pixelCount + index]!;
        const green = channels[pixelCount * 2 + index]!;
        const blue = channels[pixelCount * 3 + index]!;
        if (
            alpha === 255 &&
            red === OWNER_ICON_BACKGROUND_TOP[0] &&
            green === OWNER_ICON_BACKGROUND_TOP[1] &&
            blue === 0
        ) {
            throw new Error(`owner visual asset build/icons/icon.icns ${type} frame contains blue-tail seam pixels`);
        }
        const pixelOffset = index * 4;
        pixels[pixelOffset] = red;
        pixels[pixelOffset + 1] = green;
        pixels[pixelOffset + 2] = blue;
        pixels[pixelOffset + 3] = alpha;
    }
    return { height: size, pixels, width: size };
}
