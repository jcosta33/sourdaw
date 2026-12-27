import {
    type KOKORO_VOICE_ARTIFACTS,
    KOKORO_VOICE_BASE_URL,
    KOKORO_VOICE_SIZE_BYTES,
} from '../models/KokoroArtifactManifest';

import { sha256ArrayBuffer } from './sha256ArrayBuffer';

/** In-memory cache: voiceId → full float32 array (N × 256 floats, reshaped as flat) */
const voiceEmbeddingCache = new Map<string, Float32Array>();

/**
 * Fetch and cache the voice embedding file for a given voice.
 * Indexes into it at `tokenCount` to get the 256-dim style vector used by the model.
 *
 * The voice .bin files contain N different 256-dim embeddings, one per possible
 * sequence length. Using voices[tokenCount] conditions the prosody on sequence length
 * (the same convention used by the original Kokoro Python inference code).
 */
export async function fetchKokoroVoiceStyle(
    voice: (typeof KOKORO_VOICE_ARTIFACTS)[number],
    tokenCount: number
): Promise<Float32Array> {
    let allEmbeddings = voiceEmbeddingCache.get(voice.id);

    if (!allEmbeddings) {
        const url = `${KOKORO_VOICE_BASE_URL}/${voice.id}.bin`;
        const response = await fetch(url, {
            cache: 'no-store',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
        });
        if (!response.ok) {
            throw new Error(`Failed to fetch Kokoro voice embedding for "${voice.id}": ${response.statusText}`);
        }
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength !== KOKORO_VOICE_SIZE_BYTES) {
            throw new Error(
                `Kokoro voice embedding "${voice.id}" has ${String(buffer.byteLength)} bytes; expected ${String(KOKORO_VOICE_SIZE_BYTES)}`
            );
        }
        const digest = await sha256ArrayBuffer(buffer);
        if (digest !== voice.sha256) {
            throw new Error(`Kokoro voice embedding "${voice.id}" failed SHA-256 verification`);
        }
        allEmbeddings = new Float32Array(buffer);
        voiceEmbeddingCache.set(voice.id, allEmbeddings);
    }

    // Each embedding is 256 floats; index by tokenCount (before padding)
    if (allEmbeddings.length < 256) {
        throw new Error(
            `Kokoro voice file for "${voice.id}" is empty or corrupted (${String(allEmbeddings.length)} floats). ` +
                'Re-download the voice from AI Settings.'
        );
    }
    const maxIdx = Math.floor(allEmbeddings.length / 256) - 1;
    const idx = Math.min(tokenCount, maxIdx);
    return allEmbeddings.slice(idx * 256, idx * 256 + 256);
}
