import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { ElectronRuntimeContract } from './electronRuntimeContract.ts';

/** Parsed offsets are relative to the complete thin Mach-O file. */
type SignatureLayout = {
    signatureOffset: number;
    signatureSize: number;
    linkeditFileSizeOffset: number;
    linkeditVmSizeOffset: number;
    signatureSizeOffset: number;
};

export const MAX_FFMPEG_BYTES = 128 * 1024 * 1024;
const HEADER_SIZE = 32;
const PAGE_SIZE = 0x4000;

function safeNumber(value: bigint): number {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Mach-O value exceeds safe integer range');
    }
    return Number(value);
}

function loadCommandBounds(bytes: Buffer): { count: number; end: number } {
    if (bytes.length < HEADER_SIZE || bytes.length > MAX_FFMPEG_BYTES) {
        throw new Error('invalid Mach-O size');
    }
    if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c || bytes.readUInt32LE(12) !== 6) {
        throw new Error('expected thin ARM64 MH_DYLIB');
    }
    const count = bytes.readUInt32LE(16);
    const end = HEADER_SIZE + bytes.readUInt32LE(20);
    if (count === 0 || end > bytes.length || end - HEADER_SIZE > 1024 * 1024 || count > (end - HEADER_SIZE) / 8) {
        throw new Error('invalid load commands');
    }
    return { count, end };
}
type Linkedit = { fileOffset: number; fileSize: number; vmSize: number; vmOffset: number; fileSizeOffset: number };
type SignatureCommand = { offset: number; size: number; sizeOffset: number };

function validateSignatureGeometry(bytes: Buffer, end: number, linkedit: Linkedit, signature: SignatureCommand): void {
    if (
        linkedit.fileOffset + linkedit.fileSize !== bytes.length ||
        signature.offset < linkedit.fileOffset ||
        signature.offset < end ||
        signature.offset + signature.size !== bytes.length ||
        signature.size === 0 ||
        signature.offset % 16 !== 0 ||
        signature.size % 16 !== 0 ||
        linkedit.vmSize !== Math.ceil(linkedit.fileSize / PAGE_SIZE) * PAGE_SIZE
    ) {
        throw new Error('invalid signature geometry');
    }
}

function layout(bytes: Buffer): SignatureLayout {
    const { count, end } = loadCommandBounds(bytes);
    let cursor = HEADER_SIZE;
    let linkedit:
        { fileOffset: number; fileSize: number; vmSize: number; vmOffset: number; fileSizeOffset: number } | undefined;
    let signature: { offset: number; size: number; sizeOffset: number } | undefined;
    for (let i = 0; i < count; i += 1) {
        if (cursor + 8 > end) {
            throw new Error('truncated load command');
        }
        const command = bytes.readUInt32LE(cursor);
        const size = bytes.readUInt32LE(cursor + 4);
        if (size < 8 || size % 8 !== 0 || cursor + size > end) {
            throw new Error('invalid load command');
        }
        if (command === 0x19) {
            if (size < 72) {
                throw new Error('truncated segment');
            }
            const name = bytes
                .subarray(cursor + 8, cursor + 24)
                .toString('ascii')
                .replace(/\0.*$/, '');
            if (name === '__LINKEDIT') {
                if (linkedit !== undefined || size !== 72 || bytes.readUInt32LE(cursor + 64) !== 0) {
                    throw new Error('invalid __LINKEDIT');
                }
                linkedit = {
                    vmSize: safeNumber(bytes.readBigUInt64LE(cursor + 32)),
                    fileOffset: safeNumber(bytes.readBigUInt64LE(cursor + 40)),
                    fileSize: safeNumber(bytes.readBigUInt64LE(cursor + 48)),
                    vmOffset: cursor + 32,
                    fileSizeOffset: cursor + 48,
                };
            }
        }
        if (command === 0x1d) {
            if (signature !== undefined || size !== 16 || i !== count - 1) {
                throw new Error('invalid code signature command');
            }
            signature = {
                offset: bytes.readUInt32LE(cursor + 8),
                size: bytes.readUInt32LE(cursor + 12),
                sizeOffset: cursor + 12,
            };
        }
        cursor += size;
    }
    if (cursor !== end || linkedit === undefined || signature === undefined) {
        throw new Error('missing signature or __LINKEDIT');
    }
    validateSignatureGeometry(bytes, end, linkedit, signature);
    return {
        signatureOffset: signature.offset,
        signatureSize: signature.size,
        signatureSizeOffset: signature.sizeOffset,
        linkeditFileSizeOffset: linkedit.fileSizeOffset,
        linkeditVmSizeOffset: linkedit.vmOffset,
    };
}

/** Compare all pre-signature bytes except size fields derived from the signature allocation.
 * Signature envelopes and cryptographic verification must be validated separately before use.
 */
function compareMacosFfmpegPrefixes(upstream: Buffer, packaged: Buffer): void {
    const source = layout(upstream);
    const target = layout(packaged);
    if (
        source.signatureOffset !== target.signatureOffset ||
        source.linkeditFileSizeOffset !== target.linkeditFileSizeOffset ||
        source.linkeditVmSizeOffset !== target.linkeditVmSizeOffset ||
        source.signatureSizeOffset !== target.signatureSizeOffset
    ) {
        throw new Error('Mach-O layouts differ');
    }
    const ranges = [
        { start: source.linkeditFileSizeOffset, length: 8 },
        { start: source.linkeditVmSizeOffset, length: 8 },
        { start: source.signatureSizeOffset, length: 4 },
    ].sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const range of ranges) {
        if (
            range.start < cursor ||
            range.start + range.length > source.signatureOffset ||
            !upstream.subarray(cursor, range.start).equals(packaged.subarray(cursor, range.start))
        ) {
            throw new Error('Mach-O content differs');
        }
        cursor = range.start + range.length;
    }
    if (!upstream.subarray(cursor, source.signatureOffset).equals(packaged.subarray(cursor, source.signatureOffset))) {
        throw new Error('Mach-O content differs');
    }
}

type SignatureChild = { start: number; end: number; magic: number; slot: number };

function readSignatureChildren(
    bytes: Buffer,
    signatureOffset: number,
    count: number,
    tableEnd: number,
    end: number
): SignatureChild[] {
    const children: SignatureChild[] = [];
    for (let i = 0; i < count; i += 1) {
        const start = signatureOffset + bytes.readUInt32BE(signatureOffset + 16 + i * 8);
        if (start < tableEnd || start + 8 > end) {
            throw new Error('invalid signature child offset');
        }
        const childEnd = start + bytes.readUInt32BE(start + 4);
        if (childEnd < start + 8 || childEnd > end) {
            throw new Error('invalid signature child length');
        }
        children.push({
            start,
            end: childEnd,
            magic: bytes.readUInt32BE(start),
            slot: bytes.readUInt32BE(signatureOffset + 12 + i * 8),
        });
    }
    return children;
}

function validateSignatureChild(
    bytes: Buffer,
    child: SignatureChild,
    signatureOffset: number,
    covered: boolean
): boolean {
    if (
        child.slot !== 0 &&
        !(child.slot === 2 && child.magic === 0xfade0c01) &&
        !(child.slot === 0x10000 && child.magic === 0xfade0b01 && child.end - child.start === 8)
    ) {
        throw new Error('unsupported signature slot');
    }
    if (child.slot === 0) {
        if (covered || child.magic !== 0xfade0c02) {
            throw new Error('invalid primary CodeDirectory');
        }
        if (
            child.end - child.start < 44 ||
            bytes.readUInt32BE(child.start + 32) !== signatureOffset ||
            bytes[child.start + 36] !== 32 ||
            bytes[child.start + 37] !== 2
        ) {
            throw new Error('invalid CodeDirectory coverage');
        }
        const version = bytes.readUInt32BE(child.start + 8);
        if (version >= 0x20100 && (child.end - child.start < 48 || bytes.readUInt32BE(child.start + 44) !== 0)) {
            throw new Error('scatter CodeDirectory is not admitted');
        }
        return true;
    }
    return covered;
}

function signatureEnd(bytes: Buffer, signatureOffset: number, signatureSize: number): number {
    const allocationEnd = signatureOffset + signatureSize;
    if (signatureSize < 12 || bytes.readUInt32BE(signatureOffset) !== 0xfade0cc0) {
        throw new Error('invalid signature envelope');
    }
    const length = bytes.readUInt32BE(signatureOffset + 4);
    const count = bytes.readUInt32BE(signatureOffset + 8);
    const tableEnd = signatureOffset + 12 + count * 8;
    const end = signatureOffset + length;
    if (Math.ceil(length / 16) * 16 !== signatureSize || tableEnd > end || count === 0 || count > 32) {
        throw new Error('invalid signature index');
    }
    const children = readSignatureChildren(bytes, signatureOffset, count, tableEnd, end);
    if (new Set(children.map((child) => child.slot)).size !== children.length) {
        throw new Error('duplicate signature slot');
    }
    children.sort((a, b) => a.start - b.start);
    let cursor = tableEnd;
    let covered = false;
    const first = children[0];
    if (first !== undefined && first.start > cursor) {
        if (first.start > Math.ceil(cursor / 8) * 8 || bytes.subarray(cursor, first.start).some((byte) => byte !== 0)) {
            throw new Error('invalid signature index padding');
        }
        cursor = first.start;
    }
    for (const child of children) {
        if (child.start !== cursor) {
            throw new Error('signature children overlap or contain gaps');
        }
        covered = validateSignatureChild(bytes, child, signatureOffset, covered);
        cursor = child.end;
    }
    if (!covered || cursor !== end || end > allocationEnd) {
        throw new Error('invalid signature contents');
    }
    return end;
}

/** Validate signature envelopes and ensure any bytes beyond their declared contents match upstream. */
function compareMacosFfmpegSignatureTails(upstream: Buffer, packaged: Buffer): void {
    const source = layout(upstream);
    const target = layout(packaged);
    if (source.signatureOffset !== target.signatureOffset) {
        throw new Error('signature offsets differ');
    }
    const sourceEnd = signatureEnd(upstream, source.signatureOffset, source.signatureSize);
    if (upstream.subarray(sourceEnd).some((byte) => byte !== 0)) {
        throw new Error('upstream signature padding is nonzero');
    }
    const targetEnd = signatureEnd(packaged, target.signatureOffset, target.signatureSize);
    if (
        targetEnd > upstream.length ||
        packaged.length > upstream.length ||
        !packaged.subarray(targetEnd).equals(upstream.subarray(targetEnd, packaged.length))
    ) {
        throw new Error('signature allocation tail differs');
    }
}

/** Equal inputs are bound to the trusted pin; unequal inputs also require structural and native signature verification. */
export function verifyMacosFfmpegEquivalence(
    upstream: Buffer,
    packaged: Buffer,
    expected: string,
    scratch: string
): string {
    if (upstream.length > MAX_FFMPEG_BYTES || packaged.length > MAX_FFMPEG_BYTES) {
        throw new Error('FFmpeg input exceeds size limit');
    }
    const digest = createHash('sha256').update(upstream).digest('hex');
    if (!/^[a-f0-9]{64}$/.test(expected) || digest !== expected) {
        throw new Error('installed Electron FFmpeg digest does not match provenance');
    }
    if (upstream.equals(packaged)) {
        return digest;
    }
    compareMacosFfmpegPrefixes(upstream, packaged);
    compareMacosFfmpegSignatureTails(upstream, packaged);
    const source = join(scratch, 'runtime-ffmpeg-snapshot');
    const target = join(scratch, 'packaged-ffmpeg-snapshot');
    writeFileSync(source, upstream, { flag: 'wx' });
    writeFileSync(target, packaged, { flag: 'wx' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', source]);
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', target]);
    return digest;
}

export function desktopFfmpegDigests(
    root: string,
    temporary: string,
    ffmpeg: string,
    contract: ElectronRuntimeContract,
    runtimeRelativePath: string,
    readFile: (root: string, path: string, maxBytes: number, label: string) => Buffer
): { ffmpegSha256: string; runtimeFfmpegSha256: string } {
    const runtimePath = resolve(root, ...runtimeRelativePath.split('/'));
    const expected = contract.targets.find(
        (target) => target.platform === 'darwin' && target.arch === 'arm64'
    )?.ffmpegSha256;
    if (expected === undefined || !/^[a-f0-9]{64}$/.test(expected)) {
        throw new Error('missing pinned Electron FFmpeg digest');
    }
    let runtimeBytes: Buffer;
    try {
        runtimeBytes = readFile(root, runtimePath, MAX_FFMPEG_BYTES, 'installed Electron FFmpeg');
    } catch (error) {
        throw new Error(
            `installed Electron runtime libffmpeg.dylib is invalid: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        );
    }
    const packagedBytes = readFile(temporary, ffmpeg, MAX_FFMPEG_BYTES, 'packaged Electron FFmpeg');
    let runtimeFfmpegSha256: string;
    try {
        runtimeFfmpegSha256 = verifyMacosFfmpegEquivalence(runtimeBytes, packagedBytes, expected, temporary);
    } catch (error) {
        throw new Error(
            `packaged libffmpeg.dylib does not match the installed Electron runtime used by desktop:build: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error }
        );
    }
    return { ffmpegSha256: createHash('sha256').update(packagedBytes).digest('hex'), runtimeFfmpegSha256 };
}
