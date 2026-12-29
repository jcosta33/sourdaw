import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import {
    OWNER_VISUAL_ASSET_PATHS,
    type SurfaceContract,
} from './contracts.ts';
import {
    OWNER_ICON_BACKGROUND_BOTTOM,
    OWNER_ICON_BACKGROUND_SHA256,
    OWNER_ICON_BACKGROUND_TOP,
    OWNER_ICON_CONTAINER_BYTE_LIMIT,
    OWNER_ICON_ICNS_FRAME_SIZES,
    OWNER_ICON_ICNS_MAGIC,
    OWNER_ICON_ICNS_PIXEL_SHA256,
    OWNER_ICON_ICO_PIXEL_SHA256,
    OWNER_ICON_PARTIAL_EDGE_SHA256,
    OWNER_ICON_PNG_FILE_BYTE_LIMIT,
    OWNER_ICON_REQUIRED_ICNS_FRAMES,
    OWNER_ICON_REQUIRED_ICO_SIZES,
    decodeOwnerLegacyArgb,
    decodeOwnerRgbaPng,
    ownerIcnsFrameKey,
    readBoundedOwnerAsset,
    rgbaPixel,
    type DecodedRgbaPng,
} from './owner-icon-decoding.ts';
import { directorySha256, fileSha256 } from './repository-read.ts';

function assertOwnerCanonicalDimensions(canonical: DecodedRgbaPng, authority: DecodedRgbaPng): void {
    if (canonical.width !== 480 || canonical.height !== 480) {
        throw new Error('owner visual asset public/icon.png must be 480x480 RGBA');
    }
    if (authority.width !== 480 || authority.height !== 480) {
        throw new Error('owner visual asset public/icon-transparent.png must be 480x480 RGBA');
    }
}

function assertOwnerCanonicalOpaque(canonical: DecodedRgbaPng): void {
    for (let index = 3; index < canonical.pixels.length; index += 4) {
        if (canonical.pixels[index] !== 255) {
            throw new Error('owner visual asset public/icon.png must be fully opaque');
        }
    }
}

function assertOwnerAuthorityBorders(authority: DecodedRgbaPng): void {
    for (let x = 0; x < authority.width; x += 1) {
        if (rgbaPixel(authority, x, 0)[3] !== 0 || rgbaPixel(authority, x, authority.height - 1)[3] !== 0) {
            throw new Error('owner visual asset public/icon-transparent.png borders must be fully transparent');
        }
    }
    for (let y = 0; y < authority.height; y += 1) {
        if (rgbaPixel(authority, 0, y)[3] !== 0 || rgbaPixel(authority, authority.width - 1, y)[3] !== 0) {
            throw new Error('owner visual asset public/icon-transparent.png borders must be fully transparent');
        }
    }
}

function assertOwnerIconMarkAlignment(canonical: DecodedRgbaPng, authority: DecodedRgbaPng): void {
    let opaqueMarkPixels = 0;
    const partialEdgeHash = createHash('sha256');
    for (let y = 0; y < authority.height; y += 1) {
        for (let x = 0; x < authority.width; x += 1) {
            const source = rgbaPixel(authority, x, y);
            if (source[3] === 0) {
                continue;
            }
            const target = rgbaPixel(canonical, x, y);
            if (source[3] === 255) {
                opaqueMarkPixels += 1;
                if (source.some((channel, index) => channel !== target[index])) {
                    throw new Error(
                        'owner visual asset public/icon.png mark does not align with public/icon-transparent.png'
                    );
                }
                continue;
            }
            // These edges and tactile shadow sit on transparent alpha in authority.
            // Pin their exact source/target relationship so validation cannot alter the mark or shadow.
            const evidence = Buffer.alloc(12);
            evidence.writeUInt16BE(x, 0);
            evidence.writeUInt16BE(y, 2);
            for (let channel = 0; channel < 4; channel += 1) {
                evidence[4 + channel] = source[channel]!;
                evidence[8 + channel] = target[channel]!;
            }
            partialEdgeHash.update(evidence);
        }
    }
    if (partialEdgeHash.digest('hex') !== OWNER_ICON_PARTIAL_EDGE_SHA256) {
        throw new Error(
            'owner visual asset public/icon.png partial edges do not match public/icon-transparent.png authority'
        );
    }
    if (opaqueMarkPixels === 0) {
        throw new Error('owner visual asset public/icon-transparent.png contains no opaque mark pixels');
    }
}

function assertOwnerIconBackground(canonical: DecodedRgbaPng, authority: DecodedRgbaPng): void {
    const topPixel = rgbaPixel(canonical, 0, 0);
    const bottomPixel = rgbaPixel(canonical, 0, canonical.height - 1);
    if (
        topPixel[0] !== OWNER_ICON_BACKGROUND_TOP[0] ||
        topPixel[1] !== OWNER_ICON_BACKGROUND_TOP[1] ||
        topPixel[2] !== OWNER_ICON_BACKGROUND_TOP[2] ||
        bottomPixel[0] !== OWNER_ICON_BACKGROUND_BOTTOM[0] ||
        bottomPixel[1] !== OWNER_ICON_BACKGROUND_BOTTOM[1] ||
        bottomPixel[2] !== OWNER_ICON_BACKGROUND_BOTTOM[2]
    ) {
        throw new Error('owner visual asset public/icon.png background must be top-lit gradient #26221e -> #080706');
    }
    const backgroundHash = createHash('sha256');
    const evidence = Buffer.alloc(8);
    for (let y = 0; y < canonical.height; y += 1) {
        for (let x = 0; x < canonical.width; x += 1) {
            const sourceAlpha = rgbaPixel(authority, x, y)[3];
            if (sourceAlpha !== 0) {
                continue;
            }
            const pixel = rgbaPixel(canonical, x, y);
            evidence.writeUInt16BE(x, 0);
            evidence.writeUInt16BE(y, 2);
            evidence[4] = pixel[0];
            evidence[5] = pixel[1];
            evidence[6] = pixel[2];
            evidence[7] = pixel[3];
            backgroundHash.update(evidence);
        }
    }
    if (backgroundHash.digest('hex') !== OWNER_ICON_BACKGROUND_SHA256) {
        throw new Error('owner visual asset public/icon.png background does not match top-lit gradient');
    }
}

function assertCanonicalOwnerIcon(root: string): void {
    const canonicalPath = resolve(root, 'public/icon.png');
    const authorityPath = resolve(root, 'public/icon-transparent.png');
    const canonicalBytes = readBoundedOwnerAsset(canonicalPath, 'public/icon.png', OWNER_ICON_PNG_FILE_BYTE_LIMIT);
    const authorityBytes = readBoundedOwnerAsset(
        authorityPath,
        'public/icon-transparent.png',
        OWNER_ICON_PNG_FILE_BYTE_LIMIT
    );
    const canonical = decodeOwnerRgbaPng(canonicalBytes, 'public/icon.png');
    const authority = decodeOwnerRgbaPng(authorityBytes, 'public/icon-transparent.png');
    assertOwnerCanonicalDimensions(canonical, authority);
    assertOwnerCanonicalOpaque(canonical);
    assertOwnerAuthorityBorders(authority);
    assertOwnerIconMarkAlignment(canonical, authority);
    assertOwnerIconBackground(canonical, authority);
    const sourdawBytes = readBoundedOwnerAsset(
        resolve(root, 'sourdaw.png'),
        'sourdaw.png',
        OWNER_ICON_PNG_FILE_BYTE_LIMIT
    );
    if (!sourdawBytes.equals(canonicalBytes)) {
        throw new Error('owner visual asset sourdaw.png must match public/icon.png');
    }
}

function assertOwnerFramePixels(image: DecodedRgbaPng, expectedSha256: string, label: string): void {
    const actualSha256 = createHash('sha256').update(image.pixels).digest('hex');
    if (actualSha256 !== expectedSha256) {
        throw new Error(`owner visual asset ${label} pixels do not match the shipped rendition`);
    }
}

function assertOwnerIcnsFrames(root: string): void {
    const path = resolve(root, 'build/icons/icon.icns');
    const data = readBoundedOwnerAsset(path, 'build/icons/icon.icns', OWNER_ICON_CONTAINER_BYTE_LIMIT);
    if (data.length < 8 || !data.subarray(0, 4).equals(OWNER_ICON_ICNS_MAGIC) || data.readUInt32BE(4) !== data.length) {
        throw new Error('owner visual asset build/icons/icon.icns has an invalid container header');
    }
    const frames = new Map<string, Buffer>();
    let offset = 8;
    while (offset < data.length) {
        if (offset + 8 > data.length) {
            throw new Error('owner visual asset build/icons/icon.icns has a truncated frame header');
        }
        const typeBytes = data.subarray(offset, offset + 4);
        const type = typeBytes.toString('ascii');
        const length = data.readUInt32BE(offset + 4);
        const key = ownerIcnsFrameKey(typeBytes);
        if (length <= 8 || offset + length > data.length || frames.has(key)) {
            throw new Error(`owner visual asset build/icons/icon.icns has an invalid ${type} frame`);
        }
        frames.set(key, data.subarray(offset + 8, offset + length));
        offset += length;
    }
    for (const required of OWNER_ICON_REQUIRED_ICNS_FRAMES) {
        const payload = frames.get(ownerIcnsFrameKey(Buffer.from(required, 'ascii')));
        if (payload === undefined) {
            throw new Error(`owner visual asset build/icons/icon.icns is missing frame ${required}`);
        }
        const size = OWNER_ICON_ICNS_FRAME_SIZES[required];
        let image: DecodedRgbaPng;
        if (required === 'ic04' || required === 'ic05') {
            image = decodeOwnerLegacyArgb(payload, required, size);
        } else {
            image = decodeOwnerRgbaPng(payload, `build/icons/icon.icns ${required}`);
            if (image.width !== size || image.height !== size) {
                throw new Error(
                    `owner visual asset build/icons/icon.icns ${required} frame must be ${size}x${size} RGBA`
                );
            }
        }
        assertOwnerFramePixels(image, OWNER_ICON_ICNS_PIXEL_SHA256[required], `build/icons/icon.icns ${required}`);
    }
}

function ownerIcoDirectory(data: Buffer): { count: number; directoryEnd: number } {
    if (data.length < 6 || data.readUInt16LE(0) !== 0 || data.readUInt16LE(2) !== 1) {
        throw new Error('owner visual asset build/icons/icon.ico has an invalid container header');
    }
    const count = data.readUInt16LE(4);
    if (count === 0 || 6 + count * 16 > data.length) {
        throw new Error('owner visual asset build/icons/icon.ico has an invalid frame directory');
    }
    return { count, directoryEnd: 6 + count * 16 };
}

function readOwnerIcoFrames(
    data: Buffer,
    count: number,
    directoryEnd: number
): Array<{ end: number; size: number; start: number }> {
    const frames: Array<{ end: number; size: number; start: number }> = [];
    for (let index = 0; index < count; index += 1) {
        const offset = 6 + index * 16;
        if (offset + 16 > data.length) {
            throw new Error('owner visual asset build/icons/icon.ico has an invalid frame directory');
        }
        const widthByte = data[offset];
        const heightByte = data[offset + 1];
        if (widthByte === undefined || heightByte === undefined) {
            throw new Error('owner visual asset build/icons/icon.ico has an invalid frame directory');
        }
        const width = widthByte === 0 ? 256 : widthByte;
        const height = heightByte === 0 ? 256 : heightByte;
        const planes = data.readUInt16LE(offset + 4);
        const bitDepth = data.readUInt16LE(offset + 6);
        const length = data.readUInt32LE(offset + 8);
        const payloadOffset = data.readUInt32LE(offset + 12);
        if (
            width !== height ||
            planes !== 1 ||
            bitDepth !== 32 ||
            length === 0 ||
            payloadOffset < directoryEnd ||
            payloadOffset + length > data.length
        ) {
            throw new Error('owner visual asset build/icons/icon.ico has an invalid frame directory');
        }
        frames.push({ end: payloadOffset + length, size: width, start: payloadOffset });
    }
    return frames;
}

function assertOwnerIcoFrameOverlap(frames: Array<{ end: number; start: number }>): void {
    const orderedFrames = [...frames].sort((left, right) => left.start - right.start);
    for (let index = 1; index < orderedFrames.length; index += 1) {
        const current = orderedFrames[index];
        const previous = orderedFrames[index - 1];
        if (current === undefined || previous === undefined) {
            throw new Error('owner visual asset build/icons/icon.ico has an invalid frame directory');
        }
        if (current.start < previous.end) {
            throw new Error('owner visual asset build/icons/icon.ico has overlapping frame payloads');
        }
    }
}

function assertOwnerIcoFrameSizes(frames: Array<{ size: number }>): void {
    const sizes = frames.map(({ size }) => size);
    sizes.sort((left, right) => left - right);
    if (JSON.stringify(sizes) !== JSON.stringify(OWNER_ICON_REQUIRED_ICO_SIZES)) {
        throw new Error(
            `owner visual asset build/icons/icon.ico frame sizes must be ${OWNER_ICON_REQUIRED_ICO_SIZES.join(',')}`
        );
    }
}

function assertOwnerIcoFramePixels(
    data: Buffer,
    frames: Array<{ end: number; size: number; start: number }>
): void {
    for (const frame of frames) {
        const payload = data.subarray(frame.start, frame.end);
        const image = decodeOwnerRgbaPng(payload, `build/icons/icon.ico ${frame.size}x${frame.size}`);
        if (image.width !== frame.size || image.height !== frame.size) {
            throw new Error(
                `owner visual asset build/icons/icon.ico ${frame.size}px frame payload has wrong dimensions`
            );
        }
        const expectedSha256 = OWNER_ICON_ICO_PIXEL_SHA256[frame.size];
        if (expectedSha256 === undefined) {
            throw new Error('owner visual asset build/icons/icon.ico has an unexpected frame size');
        }
        assertOwnerFramePixels(image, expectedSha256, `build/icons/icon.ico ${frame.size}px frame`);
    }
}

function assertOwnerIcoFrames(root: string): void {
    const path = resolve(root, 'build/icons/icon.ico');
    const data = readBoundedOwnerAsset(path, 'build/icons/icon.ico', OWNER_ICON_CONTAINER_BYTE_LIMIT);
    const { count, directoryEnd } = ownerIcoDirectory(data);
    const frames = readOwnerIcoFrames(data, count, directoryEnd);
    assertOwnerIcoFrameOverlap(frames);
    assertOwnerIcoFrameSizes(frames);
    assertOwnerIcoFramePixels(data, frames);
}

export function assertOwnerVisualAssetIntegrity(root: string): void {
    assertCanonicalOwnerIcon(root);
    assertOwnerIcnsFrames(root);
    assertOwnerIcoFrames(root);
}

export function ownerVisualAssetReleaseInventoryContract(root: string): SurfaceContract {
    assertOwnerVisualAssetIntegrity(root);
    const files = [
        'public/favicon.ico',
        'public/icon-192.png',
        'public/icon-transparent.png',
        'public/icon.png',
        'sourdaw.png',
    ];
    return {
        kind: 'owner-created-asset',
        paths: [...OWNER_VISUAL_ASSET_PATHS],
        sources: ['owner attestation: Jose Costa, 2026-08-21', 'public/icon.png'],
        revisions: [
            'git:130452d6d989b0f02ca81c36c2cf25178d6da362:public/icon.png',
            'git:ddee040560bbdf5f954b8970d8e2fe736cd6d9b8:public/logo-parts',
            'derived renditions',
        ],
        digests: [
            ...files.map((path) => `sha256:${fileSha256(resolve(root, path))}:${path}`),
            `tree-sha256:${directorySha256(root, 'public/logo-parts')}:public/logo-parts`,
            `tree-sha256:${directorySha256(root, 'build/icons')}:build/icons`,
        ],
        licenses: ['Apache-2.0'],
    };
}

