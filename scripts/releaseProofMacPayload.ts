import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

import { findFuseMismatches } from './flipElectronFuses.ts';

import type { FuseV1Options, FuseState } from '@electron/fuses';

const FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
const MACH_HEADER_64_SIZE = 32;
const CPU_TYPE_ARM64 = 0x0100000c;
type MacPayloadInput = {
    readBuffer: (descriptor: number, length: number, position: number) => Buffer | undefined;
    machLoadCommandBytes: number;
    fuseWireBytes: number;
    hashChunkBytes: number;
};

function loadCommandError(bytes: Buffer): string | undefined {
    const commandCount = bytes.readUInt32LE(16);
    const commandBytes = bytes.readUInt32LE(20);
    const commandEnd = MACH_HEADER_64_SIZE + commandBytes;
    if (commandCount === 0 || commandBytes === 0 || commandEnd > bytes.length) {
        return 'load-command table is empty or truncated';
    }
    let offset = MACH_HEADER_64_SIZE;
    for (let index = 0; index < commandCount; index += 1) {
        if (offset + 8 > commandEnd) {
            return 'load-command header is truncated';
        }
        const command = bytes.readUInt32LE(offset);
        const commandSize = bytes.readUInt32LE(offset + 4);
        if (command === 0 || commandSize < 8 || commandSize % 8 !== 0 || offset + commandSize > commandEnd) {
            return 'load-command table is malformed';
        }
        offset += commandSize;
    }
    return offset === commandEnd ? undefined : 'load-command byte count does not match the header';
}

function openRegularPayload(path: string): { descriptor: number; size: number } | undefined {
    if (
        typeof constants.O_NOFOLLOW !== 'number' ||
        constants.O_NOFOLLOW === 0 ||
        typeof constants.O_NONBLOCK !== 'number' ||
        constants.O_NONBLOCK === 0
    ) {
        throw new Error('Mac payload verification requires no-follow nonblocking file admission');
    }
    let descriptor: number;
    try {
        descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (
            error instanceof Error &&
            'code' in error &&
            (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')
        ) {
            return undefined;
        }
        throw error;
    }
    let admitted = false;
    try {
        const metadata = fstatSync(descriptor);
        if (!metadata.isFile()) {
            return undefined;
        }
        admitted = true;
        return { descriptor, size: metadata.size };
    } finally {
        if (!admitted) {
            closeSync(descriptor);
        }
    }
}

function machOError(path: string, expectedFileType: number, input: MacPayloadInput): string | undefined {
    const file = openRegularPayload(path);
    if (file === undefined) {
        return 'file is missing';
    }
    const { descriptor } = file;
    let bytes: Buffer;
    try {
        const header = input.readBuffer(descriptor, MACH_HEADER_64_SIZE, 0);
        if (header === undefined || header.readUInt32LE(0) !== 0xfeedfacf) {
            return 'header is not a thin 64-bit little-endian Mach-O';
        }
        const commandBytes = header.readUInt32LE(20);
        if (commandBytes > input.machLoadCommandBytes) {
            return 'load-command table exceeds the read limit';
        }
        bytes = input.readBuffer(descriptor, MACH_HEADER_64_SIZE + commandBytes, 0) ?? Buffer.alloc(0);
    } finally {
        closeSync(descriptor);
    }
    if (bytes.length < MACH_HEADER_64_SIZE || bytes.readUInt32LE(0) !== 0xfeedfacf) {
        return 'header is not a thin 64-bit little-endian Mach-O';
    }
    if (bytes.readUInt32LE(4) !== CPU_TYPE_ARM64) {
        return 'CPU type is not arm64';
    }
    if (bytes.readUInt32LE(12) !== expectedFileType) {
        return `file type is not ${String(expectedFileType)}`;
    }
    return loadCommandError(bytes);
}

export function validateMachO(
    path: string,
    expectedFileType: number,
    label: string,
    errors: string[],
    input: MacPayloadInput
): void {
    const error = machOError(path, expectedFileType, input);
    if (error !== undefined) {
        errors.push(`${label} is not a valid thin arm64 Mach-O ${String(expectedFileType)}: ${error}`);
    }
}

export function validatePackagedFuses(path: string, errors: string[], input: MacPayloadInput): void {
    const file = openRegularPayload(path);
    if (file === undefined) {
        errors.push('desktop Electron framework fuse wire is missing');
        return;
    }
    const { descriptor, size } = file;
    const sentinels: number[] = [];
    try {
        let position = 0;
        let carry = Buffer.alloc(0);
        while (position < size && sentinels.length < 2) {
            const chunk = Buffer.allocUnsafe(Math.min(input.hashChunkBytes, size - position));
            const bytesRead = readSync(descriptor, chunk, 0, chunk.length, position);
            if (bytesRead === 0) {
                break;
            }
            const data = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
            let offset = data.indexOf(FUSE_SENTINEL);
            while (offset !== -1) {
                sentinels.push(position - carry.length + offset);
                offset = data.indexOf(FUSE_SENTINEL, offset + 1);
            }
            carry = data.subarray(Math.max(0, data.length - FUSE_SENTINEL.length + 1));
            position += bytesRead;
        }
        const [sentinel] = sentinels;
        if (sentinel === undefined || sentinels.length !== 1) {
            errors.push('desktop Electron framework must contain exactly one fuse wire');
            return;
        }
        const header = sentinel + FUSE_SENTINEL.length;
        const prefix = input.readBuffer(descriptor, 2, header);
        if (prefix === undefined || prefix[0] !== 1) {
            errors.push('desktop Electron framework fuse wire version is invalid');
            return;
        }
        const length = prefix[1] ?? 0;
        if (length === 0 || length > input.fuseWireBytes) {
            errors.push('desktop Electron framework fuse wire is truncated');
            return;
        }
        const states = input.readBuffer(descriptor, length, header + 2);
        if (states === undefined) {
            errors.push('desktop Electron framework fuse wire is truncated');
            return;
        }
        const wire: Partial<Record<FuseV1Options, FuseState>> = {};
        for (let index = 0; index < states.length; index += 1) {
            wire[index as FuseV1Options] = states[index];
        }
        const mismatches = findFuseMismatches(wire);
        if (mismatches.length > 0) {
            errors.push(`desktop Electron REQUIRED_FUSES mismatch: ${mismatches.join('; ')}`);
        }
    } finally {
        closeSync(descriptor);
    }
}
