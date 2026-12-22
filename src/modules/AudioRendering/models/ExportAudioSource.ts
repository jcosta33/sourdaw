/** Borrowed PCM. A consumer must finish before the render owner admits its next buffer. */
type ExportPcmShape = {
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    /** Export-only normalization, applied during quantization without rewriting borrowed PCM. */
    readonly gain?: number;
    /** Raw finite sample peak, measured before gain by the complete target pass. */
    readonly samplePeak?: number;
    /**
     * The highest peak, after `gain`, among the files that must keep their balance with this one, so
     * they are all turned down alike. It must cover every scaled file written from this source: that
     * file's own peak is then not measured, and its over gain answers to this alone. A stem export
     * sets it for every stem. Loudness-normalised stems are not covered and carry none.
     */
    readonly setPeak?: number;
    /** The export asked for loudness normalisation, so peaks above full scale are still scaled down. */
    readonly normalized?: boolean;
};

export type ExportAudioSource = ExportPcmShape &
    (
        | { getChannelData: (channel: number) => Float32Array; readChannels?: never }
        | { readChannels: (start: number, length: number) => readonly Float32Array[]; getChannelData?: never }
    );

export type ExportByteWriter = {
    write: (bytes: Uint8Array) => Promise<void>;
    checkCancelled?: () => void;
};

/** What a streaming encode applied to keep its file within full scale; 1 when it lowered nothing. */
export type ExportEncodeResult = {
    readonly overGain: number;
};
