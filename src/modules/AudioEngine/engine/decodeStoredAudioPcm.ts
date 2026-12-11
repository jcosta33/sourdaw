import { STORED_PCM_RANGE_BYTES } from '../models/AudioBufferStorageSchema';
import { type BlobAudioPcm, type SerializedAudioBuffer } from '../models/SerializedAudioBuffer';

let storedBlobReadTail = Promise.resolve();

type StoredTypedPcm = Pick<SerializedAudioBuffer, 'sampleRate' | 'numberOfChannels' | 'channelData'>;
type CreateBuffer = (channels: number, frames: number, sampleRate: number) => AudioBuffer;

function decodeTypedPcm(data: StoredTypedPcm, createBuffer: CreateBuffer): AudioBuffer {
    const [firstChannel] = data.channelData;
    if (firstChannel === undefined) {
        throw new Error('Stored PCM has no channels');
    }
    const buffer = createBuffer(data.numberOfChannels, firstChannel.length, data.sampleRate);
    for (const [channel, samples] of data.channelData.entries()) {
        buffer.getChannelData(channel).set(samples);
    }
    return buffer;
}

/** Decode persisted PCM into its sole runtime buffer, outside the IndexedDB transaction. */
export async function decodeStoredAudioPcm(
    data: StoredTypedPcm | BlobAudioPcm,
    createBuffer: CreateBuffer,
    readRange: (blob: Blob, start: number, end: number) => Promise<ArrayBuffer>,
    shouldContinue?: () => boolean
): Promise<AudioBuffer | null> {
    if (shouldContinue?.() === false) {
        return null;
    }
    if ('channelData' in data) {
        return decodeTypedPcm(data, createBuffer);
    }
    const previousRead = storedBlobReadTail;
    const turn = Promise.withResolvers<void>();
    storedBlobReadTail = turn.promise;
    try {
        await previousRead;
        if (shouldContinue?.() === false) {
            return null;
        }
        const [firstChannel] = data.channelBlobs;
        if (firstChannel === undefined) {
            throw new Error('Stored PCM has no channels');
        }
        const frameBytes = Float32Array.BYTES_PER_ELEMENT;
        const buffer = createBuffer(data.numberOfChannels, firstChannel.size / frameBytes, data.sampleRate);
        for (const [channel, blob] of data.channelBlobs.entries()) {
            for (let start = 0; start < blob.size; start += STORED_PCM_RANGE_BYTES) {
                const end = Math.min(start + STORED_PCM_RANGE_BYTES, blob.size);
                const bytes = await readRange(blob, start, end);
                if (shouldContinue?.() === false) {
                    return null;
                }
                if (bytes.byteLength !== end - start) {
                    throw new Error('Stored PCM range has an unexpected length');
                }
                buffer.copyToChannel(new Float32Array(bytes), channel, start / frameBytes);
            }
        }
        return buffer;
    } finally {
        turn.resolve();
    }
}
