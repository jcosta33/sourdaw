import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { verifyMacosFfmpegEquivalence } from '../macosFfmpegProvenance';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

function fixture(): Buffer {
    const bytes = Buffer.alloc(0x150);
    bytes.writeUInt32LE(0xfeedfacf, 0);
    bytes.writeUInt32LE(0x0100000c, 4);
    bytes.writeUInt32LE(6, 12);
    bytes.writeUInt32LE(2, 16);
    bytes.writeUInt32LE(88, 20);
    bytes.writeUInt32LE(0x19, 32);
    bytes.writeUInt32LE(72, 36);
    bytes.write('__LINKEDIT', 40);
    bytes.writeBigUInt64LE(0x4000n, 64);
    bytes.writeBigUInt64LE(0x80n, 72);
    bytes.writeBigUInt64LE(0xd0n, 80);
    bytes.writeUInt32LE(0x1d, 104);
    bytes.writeUInt32LE(16, 108);
    bytes.writeUInt32LE(0x100, 112);
    bytes.writeUInt32LE(80, 116);
    bytes.writeUInt32BE(0xfade0cc0, 0x100);
    bytes.writeUInt32BE(72, 0x104);
    bytes.writeUInt32BE(1, 0x108);
    bytes.writeUInt32BE(24, 0x110);
    bytes.writeUInt32BE(0xfade0c02, 0x118);
    bytes.writeUInt32BE(48, 0x11c);
    bytes.writeUInt32BE(0x20100, 0x120);
    bytes.writeUInt32BE(0x100, 0x138);
    bytes[0x13c] = 32;
    bytes[0x13d] = 2;
    return bytes;
}

function digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

describe('macOS FFmpeg provenance', () => {
    it('binds the exact runtime digest', () => {
        const directory = mkdtempSync(join(tmpdir(), 'ffmpeg-proof-test-'));
        try {
            const source = Buffer.from('fixture');
            expect(verifyMacosFfmpegEquivalence(source, source, digest(source), directory)).toBe(digest(source));
            expect(() => verifyMacosFfmpegEquivalence(source, source, '0'.repeat(64), directory)).toThrow('provenance');
            expect(() => verifyMacosFfmpegEquivalence(source, Buffer.from('other'), digest(source), directory)).toThrow(
                'Mach-O'
            );
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('rejects nonzero upstream padding beyond a shorter packaged allocation', () => {
        const source = Buffer.alloc(0x160);
        fixture().copy(source);
        source.writeBigUInt64LE(0xe0n, 80);
        source.writeUInt32LE(96, 116);
        source.writeUInt32BE(88, 0x104);
        source.writeUInt32BE(64, 0x11c);
        const target = fixture();
        const native = vi.mocked(execFileSync);
        native.mockReset();
        const positiveDirectory = mkdtempSync(join(tmpdir(), 'ffmpeg-proof-test-'));
        try {
            expect(verifyMacosFfmpegEquivalence(source, target, digest(source), positiveDirectory)).toBe(
                digest(source)
            );
            expect(native).toHaveBeenCalledTimes(2);
        } finally {
            rmSync(positiveDirectory, { recursive: true, force: true });
        }
        source[0x15f] = 1;
        native.mockReset();
        const directory = mkdtempSync(join(tmpdir(), 'ffmpeg-proof-test-'));
        try {
            expect(() => verifyMacosFfmpegEquivalence(source, target, digest(source), directory)).toThrow(
                'upstream signature padding is nonzero'
            );
            expect(native).not.toHaveBeenCalled();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('verifies exact snapshots and rejects transformed-file mutations', () => {
        const source = fixture();
        const target = Buffer.from(source);
        target[0x12c] = 1;
        const native = vi.mocked(execFileSync);
        const withScratch = (action: (directory: string) => void): void => {
            const directory = mkdtempSync(join(tmpdir(), 'ffmpeg-proof-test-'));
            try {
                action(directory);
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        };
        native.mockReset();
        native.mockImplementation((file, args) => {
            expect(file).toBe('/usr/bin/codesign');
            expect(args?.slice(0, 2)).toEqual(['--verify', '--strict']);
            const path = args?.[2];
            expect(typeof path).toBe('string');
            expect(readFileSync(String(path))).toEqual(
                String(path).endsWith('runtime-ffmpeg-snapshot') ? source : target
            );
            return Buffer.alloc(0);
        });
        withScratch((directory) => {
            expect(verifyMacosFfmpegEquivalence(source, target, digest(source), directory)).toBe(digest(source));
            expect(native).toHaveBeenCalledTimes(2);
        });
        const cases = [
            [0x7f, 'Mach-O content differs'],
            [64, 'invalid signature geometry'],
            [112, 'invalid signature geometry'],
            [0x138, 'invalid CodeDirectory coverage'],
            [0x14f, 'signature allocation tail differs'],
            [0x10f, 'unsupported signature slot'],
        ] as const;
        for (const [offset, message] of cases) {
            const changed = Buffer.from(target);
            changed[offset] = (changed[offset] ?? 0) ^ 1;
            native.mockClear();
            withScratch((directory) => {
                expect(() => verifyMacosFfmpegEquivalence(source, changed, digest(source), directory)).toThrow(message);
                expect(native).not.toHaveBeenCalled();
            });
        }
        native.mockReset();
        native.mockImplementation(() => {
            throw new Error('native signature refusal');
        });
        withScratch((directory) => {
            expect(() => verifyMacosFfmpegEquivalence(source, target, digest(source), directory)).toThrow(
                'native signature refusal'
            );
        });
        native.mockReset();
    });
});
