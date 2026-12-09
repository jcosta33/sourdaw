import { isValidSerializedAudioBuffer, type BlobAudioPcm } from '../models/SerializedAudioBuffer';

import {
    isValidStoredAudioPcm,
    readDurableAudioBufferRevision,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from './audioBufferPersistenceIdentity';

export type OrdinaryStoredBuffer =
    | (Omit<PreparedSerializedAudioBuffer, 'lastAccessed' | 'sizeInBytes'> & {
          lastAccessed?: number;
          sizeInBytes?: number;
      })
    | (BlobAudioPcm & { lastAccessed: number });

export function readOrdinaryStoredBuffer(data: unknown): OrdinaryStoredBuffer | null {
    if (isValidStoredAudioPcm(data)) {
        return data;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return null;
    }
    if ('format' in data || 'channelBlobs' in data) {
        return null;
    }
    return readLegacyOrdinaryStoredBuffer(data as Record<string, unknown>);
}

function readLegacyOrdinaryStoredBuffer(data: Record<string, unknown>): OrdinaryStoredBuffer | null {
    const { sampleRate, numberOfChannels, channelData, lastAccessed, sizeInBytes } = data;
    if (!Array.isArray(channelData)) {
        return null;
    }
    if (lastAccessed !== undefined && (typeof lastAccessed !== 'number' || !Number.isFinite(lastAccessed))) {
        return null;
    }
    const firstChannel: unknown = channelData[0];
    const inferredSize = ArrayBuffer.isView(firstChannel) ? firstChannel.byteLength * channelData.length : 0;
    const normalized = {
        sampleRate,
        numberOfChannels,
        channelData,
        sizeInBytes: sizeInBytes === undefined ? inferredSize : sizeInBytes,
    };
    if (!isValidSerializedAudioBuffer(normalized)) {
        return null;
    }
    const validated: OrdinaryStoredBuffer = {
        sampleRate: normalized.sampleRate,
        numberOfChannels: normalized.numberOfChannels,
        channelData: normalized.channelData,
    };
    if (lastAccessed !== undefined) {
        validated.lastAccessed = lastAccessed;
    }
    if (sizeInBytes !== undefined) {
        validated.sizeInBytes = normalized.sizeInBytes;
    }
    return validated;
}

export function isValidBufferMetadata(metadata: unknown, sizeInBytes: number): metadata is PreparedAudioBufferMetadata {
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
        return false;
    }
    const candidate = metadata as Record<string, unknown>;
    return (
        typeof candidate.lastAccessed === 'number' &&
        Number.isFinite(candidate.lastAccessed) &&
        candidate.sizeInBytes === sizeInBytes &&
        (candidate.freezeProjectId === undefined ||
            (typeof candidate.freezeProjectId === 'number' &&
                Number.isSafeInteger(candidate.freezeProjectId) &&
                candidate.freezeProjectId >= 0))
    );
}

export function hasMatchingStoredPcmMetadata(data: OrdinaryStoredBuffer, meta: unknown): boolean {
    return 'channelData' in data || readDurableAudioBufferRevision(data, meta) !== null;
}

/** The record's persisted `sizeInBytes`, or the same total recomputed from the
 * channels when the field is missing. A record written by a build older than
 * the field would otherwise seed a metadata row claiming zero bytes, and the
 * size collector would then evict everything else before touching it. */
export function recordSizeInBytes(
    record: Pick<BlobAudioPcm, 'channelBlobs' | 'sizeInBytes'> | { channelData: Float32Array[]; sizeInBytes?: unknown }
): number {
    if ('channelBlobs' in record) {
        return record.sizeInBytes;
    }
    if (typeof record.sizeInBytes === 'number' && Number.isFinite(record.sizeInBytes)) {
        return record.sizeInBytes;
    }
    return record.channelData.reduce((total, channel) => total + channel.byteLength, 0);
}

export function readLegacyCollectionMetadata(
    value: unknown
): { lastAccessed: number | undefined; sizeInBytes: number } | null {
    if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        'format' in value ||
        'channelBlobs' in value
    ) {
        return null;
    }
    const { channelData, lastAccessed, sizeInBytes } = value as Record<string, unknown>;
    if (
        !Array.isArray(channelData) ||
        channelData.length === 0 ||
        !channelData.every(
            (channel: unknown): channel is Float32Array =>
                ArrayBuffer.isView(channel) && Object.prototype.toString.call(channel) === '[object Float32Array]'
        ) ||
        (lastAccessed !== undefined && (typeof lastAccessed !== 'number' || !Number.isFinite(lastAccessed)))
    ) {
        return null;
    }
    // Older rows may carry a size estimate that differs from the PCM byte length.
    return { lastAccessed, sizeInBytes: recordSizeInBytes({ channelData, sizeInBytes }) };
}
