import { RENDER_QUANTUM_FRAMES, RENDER_SEGMENT_SECONDS } from './constants';

/**
 * Frames between two cancel checkpoints of `renderInSegments`: the segment
 * length rounded to a whole number of render quanta, and never less than one.
 * At 48 kHz one second is exactly 48 000 frames; at 44.1 kHz it is 44 160, so
 * checkpoints drift off whole seconds. Anything that must stay clear of a
 * checkpoint's quantum has to work from this length, not from seconds.
 */
export function checkpointSegmentFrames(sampleRate: number, segmentSeconds = RENDER_SEGMENT_SECONDS): number {
    const rawSegmentFrames = Math.round(segmentSeconds * sampleRate);
    return Math.max(
        RENDER_QUANTUM_FRAMES,
        Math.round(rawSegmentFrames / RENDER_QUANTUM_FRAMES) * RENDER_QUANTUM_FRAMES
    );
}
