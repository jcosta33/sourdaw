import type { RecordingSession } from './recordingSession';

export function resolvePartialPrefixFrames(
    session: RecordingSession,
    sampleZeroContextFrame: number | null
): number | undefined {
    const prefix = session.manualStop?.prefix;
    if (prefix !== undefined) {
        return prefix.frameCount;
    }
    const requestedFrame = session.manualStop?.requestedFrame;
    if (requestedFrame !== undefined && sampleZeroContextFrame !== null) {
        return Math.max(0, requestedFrame - sampleZeroContextFrame);
    }
    return undefined;
}
