import { hashBytesSha256, parseContentAddressedWavHash } from '#/infra/archive/contentHash';
import { getAudioContext } from '#/modules/AudioEngine/useCases';

export type DecodedDawProjectAssets = {
    /** The decoded AudioBuffers themselves. These used to be base64-encoded
     * here and decoded again inside the project transition a few frames later,
     * an encode/decode round trip that never crossed JSON (ADR 0013). */
    audioBuffers: Record<string, AudioBuffer>;
    bufferIdsByPath: Map<string, string>;
    assetHashesByPath: Map<string, string>;
    failedPaths: string[];
};

export type DecodeDawProjectAssetsInput = {
    audioAssets: Map<string, Uint8Array>;
    shouldContinue?: () => boolean;
};

export async function decodeDawProjectAssets({
    audioAssets,
    shouldContinue,
}: DecodeDawProjectAssetsInput): Promise<DecodedDawProjectAssets> {
    const bufferIdsByPath = new Map<string, string>();
    const assetHashesByPath = new Map<string, string>();
    const failedPaths: string[] = [];
    const decodedAssets: Array<{ path: string; bufferId: string; buffer: AudioBuffer; assetHash: string }> = [];

    const context = getAudioContext();
    if (!context || audioAssets.size === 0) {
        if (audioAssets.size > 0) {
            for (const path of audioAssets.keys()) {
                failedPaths.push(path);
            }
        }
        return { audioBuffers: {}, bufferIdsByPath, assetHashesByPath, failedPaths };
    }

    for (const [path, bytes] of audioAssets) {
        if (shouldContinue?.() === false) {
            break;
        }
        const assetHash = hashBytesSha256(bytes);
        const expectedHash = parseContentAddressedWavHash(path, 'audio');
        if (expectedHash !== null && assetHash !== expectedHash) {
            failedPaths.push(path);
            continue;
        }
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        try {
            const buffer = await context.decodeAudioData(copy.buffer);
            if (shouldContinue?.() === false) {
                break;
            }
            const id = `audio-${crypto.randomUUID()}`;
            decodedAssets.push({ path, bufferId: id, buffer, assetHash });
        } catch {
            failedPaths.push(path);
        }
    }

    if (shouldContinue?.() === false) {
        return { audioBuffers: {}, bufferIdsByPath, assetHashesByPath, failedPaths };
    }

    const audioBuffers: Record<string, AudioBuffer> = {};
    for (const { path, bufferId, buffer, assetHash } of decodedAssets) {
        audioBuffers[bufferId] = buffer;
        bufferIdsByPath.set(path, bufferId);
        assetHashesByPath.set(path, assetHash);
    }

    return { audioBuffers, bufferIdsByPath, assetHashesByPath, failedPaths };
}
