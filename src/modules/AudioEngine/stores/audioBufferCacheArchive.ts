import { createAudioExportTooLargeError } from '../errors/AudioExportTooLargeError';
import { STORED_PCM_RANGE_BYTES } from '../models/AudioBufferStorageSchema';

import type { OrdinaryStoredBuffer } from '../transformers/ordinaryStoredAudioPcm';

/** Serialized form of an AudioBuffer embedded inside a .sourdaw project file.
 * Each channel's Float32 PCM data is base64-encoded to survive JSON round-trips.
 *
 * This shape exists for the explicit, user-initiated `.sourdaw` export and the
 * import that reads one back. No live persistence path produces it: the save
 * snapshot references buffers by id and the PCM itself lives in this module's
 * IndexedDB store as binary PCM, in legacy typed arrays or immutable channel Blobs. */
export type ExportedAudioBuffer = {
    sampleRate: number;
    numberOfChannels: number;
    /** One base64-encoded Float32Array string per channel, in channel order. */
    channelData: string[];
    freezeProjectId?: number;
};

/** Base64-encode one channel of PCM for the `.sourdaw` export. The only caller
 * is `exportBuffers`; nothing on a live persistence path may reach this. */
export async function float32ToBase64(arr: Float32Array): Promise<string> {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const CHUNK = 8192;
    const YIELD_EVERY = 32; // yield to main thread every 32 chunks (~256 KB)
    let binary = '';
    let chunkIndex = 0;
    for (let index = 0; index < bytes.length; index += CHUNK) {
        const chunk = bytes.subarray(index, index + CHUNK);
        binary = buildText(() => binary + String.fromCharCode.apply(null, Array.from(chunk)));
        if (++chunkIndex % YIELD_EVERY === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
    }
    return buildText(() => btoa(binary));
}

/** Turn bytes already in memory into text. That can only fail because the text
 * is longer than this engine holds, whose limit and error differ by engine. */
function buildText(build: () => string): string {
    try {
        return build();
    } catch (error) {
        throw createAudioExportTooLargeError(error);
    }
}

/** Base64 pieces join without intermediate padding when non-final ranges end on 3-byte boundaries. */
async function blobPcmToBase64(blob: Blob): Promise<string> {
    const rangeBytes = STORED_PCM_RANGE_BYTES - (STORED_PCM_RANGE_BYTES % 3);
    const encoded: string[] = [];
    for (let start = 0; start < blob.size; start += rangeBytes) {
        const end = Math.min(start + rangeBytes, blob.size);
        const bytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
        if (bytes.length !== end - start) {
            throw new Error('Stored PCM range has an unexpected length');
        }
        encoded.push(
            buildText(() => {
                let binary = '';
                for (let offset = 0; offset < bytes.length; offset += 8192) {
                    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
                }
                return btoa(binary);
            })
        );
    }
    return buildText(() => encoded.join(''));
}

export async function encodeStoredPcmChannels(data: OrdinaryStoredBuffer): Promise<string[]> {
    if ('channelData' in data) {
        return Promise.all(data.channelData.map(float32ToBase64));
    }
    const channels: string[] = [];
    for (const blob of data.channelBlobs) {
        channels.push(await blobPcmToBase64(blob));
    }
    return channels;
}

export function base64ToFloat32(b64: string): Float32Array {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new Float32Array(bytes.buffer);
}

function hasValidArchivedAudioShape(data: ExportedAudioBuffer): boolean {
    return !(
        !Number.isFinite(data.sampleRate) ||
        data.sampleRate <= 0 ||
        !Number.isInteger(data.numberOfChannels) ||
        data.numberOfChannels <= 0 ||
        data.channelData.length !== data.numberOfChannels ||
        (data.freezeProjectId !== undefined &&
            (!Number.isSafeInteger(data.freezeProjectId) || data.freezeProjectId < 0))
    );
}

export function isValidExportedAudioBuffer(data: ExportedAudioBuffer): boolean {
    if (!hasValidArchivedAudioShape(data)) {
        return false;
    }
    let byteLength: number | undefined;
    try {
        for (const channel of data.channelData) {
            const length = atob(channel).length;
            if (length === 0 || length % Float32Array.BYTES_PER_ELEMENT !== 0) {
                return false;
            }
            byteLength ??= length;
            if (length !== byteLength) {
                return false;
            }
        }
    } catch {
        return false;
    }
    return true;
}
