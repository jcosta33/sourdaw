export type SerializedAudioBuffer = {
    sampleRate: number;
    numberOfChannels: number;
    channelData: Float32Array[];
    sizeInBytes: number;
};

function isFloat32Array(value: unknown): value is Float32Array {
    return Object.prototype.toString.call(value) === '[object Float32Array]';
}

export function isValidSerializedAudioBuffer(value: unknown): value is SerializedAudioBuffer {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const candidate = value as Record<string, unknown>;
    const channelData = candidate.channelData;
    if (!Array.isArray(channelData) || !channelData.every(isFloat32Array)) {
        return false;
    }
    const length = channelData[0]?.length ?? 0;
    const sizeInBytes = channelData.reduce((total, channel) => total + channel.byteLength, 0);
    return (
        typeof candidate.sampleRate === 'number' &&
        Number.isFinite(candidate.sampleRate) &&
        candidate.sampleRate > 0 &&
        typeof candidate.numberOfChannels === 'number' &&
        Number.isInteger(candidate.numberOfChannels) &&
        candidate.numberOfChannels > 0 &&
        length > 0 &&
        channelData.length === candidate.numberOfChannels &&
        channelData.every((channel) => channel.length === length) &&
        candidate.sizeInBytes === sizeInBytes
    );
}

/** Immutable ordinary PCM staged from authenticated project folder ranges. */
export type BlobAudioPcm = {
    format: 'blob-pcm-v1';
    sampleRate: number;
    numberOfChannels: number;
    channelBlobs: Blob[];
    sizeInBytes: number;
};

export type StoredAudioPcm = SerializedAudioBuffer | BlobAudioPcm;

function hasValidBlobChannels(channelBlobs: unknown, numberOfChannels: number, sizeInBytes: unknown): boolean {
    if (!Array.isArray(channelBlobs) || channelBlobs.length !== numberOfChannels) {
        return false;
    }
    const channelBytes = channelBlobs[0] instanceof Blob ? channelBlobs[0].size : 0;
    return (
        Number.isSafeInteger(channelBytes) &&
        channelBytes > 0 &&
        channelBytes % Float32Array.BYTES_PER_ELEMENT === 0 &&
        Number.isSafeInteger(sizeInBytes) &&
        sizeInBytes === channelBytes * numberOfChannels &&
        Array.from(channelBlobs).every((blob) => blob instanceof Blob && blob.size === channelBytes)
    );
}

export function isValidBlobAudioPcm(value: unknown): value is BlobAudioPcm {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const { format, sampleRate, numberOfChannels, channelBlobs, sizeInBytes } = value as Record<string, unknown>;
    if (
        format !== 'blob-pcm-v1' ||
        'channelData' in value ||
        typeof sampleRate !== 'number' ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0 ||
        typeof numberOfChannels !== 'number' ||
        !Number.isSafeInteger(numberOfChannels) ||
        numberOfChannels <= 0
    ) {
        return false;
    }
    return hasValidBlobChannels(channelBlobs, numberOfChannels, sizeInBytes);
}
