/**
 * One render a preview measurement kept for playback, under the digest of its geometry and samples. The
 * geometry and address describe the measured render; `buffer` holds its frames from `firstFrame` on,
 * all of them or an excerpt, and `byteSize` is what `buffer` holds. A render is kept once per pair it is a
 * side of, because each pair cuts its own excerpt.
 */
export type AgentMeasurementArtifact = {
    readonly owner: 'agent-measurement';
    readonly retention: 'session';
    readonly contentAddress: string;
    /** The pair this side belongs to; a pair is stored, replaced and evicted whole. */
    readonly pairId: string;
    /** The project revision the render was checked against before and after it ran. */
    readonly sourceRevision: string;
    readonly renderedAt: number;
    readonly sampleRate: number;
    readonly frameCount: number;
    readonly channelCount: number;
    readonly durationSeconds: number;
    readonly firstFrame: number;
    /** Integrated loudness of `buffer` when the pair is an excerpt, `null` if it has none or the pair is whole. */
    readonly excerptLoudness: number | 'too-short' | 'silent' | 'unknown' | null;
    readonly byteSize: number;
    readonly buffer: AudioBuffer;
};
