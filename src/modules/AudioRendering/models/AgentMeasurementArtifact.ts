/**
 * One render a preview measurement kept for playback, under the digest of its geometry and samples. The
 * geometry and address describe the measured render; `buffer` holds its frames from `firstFrame` on,
 * all of them or an excerpt, and `byteSize` is what `buffer` holds.
 */
export type AgentMeasurementArtifact = {
    readonly owner: 'agent-measurement';
    readonly retention: 'session';
    readonly contentAddress: string;
    /** The project revision the render was checked against before and after it ran. */
    readonly sourceRevision: string;
    readonly renderedAt: number;
    readonly sampleRate: number;
    readonly frameCount: number;
    readonly channelCount: number;
    readonly durationSeconds: number;
    readonly firstFrame: number;
    readonly byteSize: number;
    readonly buffer: AudioBuffer;
};
