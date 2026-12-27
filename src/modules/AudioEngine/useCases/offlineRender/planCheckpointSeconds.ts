import { checkpointSegmentFrames } from './checkpointSegmentFrames';

/**
 * Places checkpoints on the render-quantum grid, strictly inside the render.
 *
 * `suspend()` only accepts times that land on a 128-frame boundary and that the
 * render has not already passed, so both ends are excluded and every candidate
 * is snapped to the nearest quantum.
 */
export function planCheckpointSeconds({
    durationSeconds,
    segmentSeconds,
    sampleRate,
}: {
    durationSeconds: number;
    segmentSeconds: number;
    sampleRate: number;
}): number[] {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || segmentSeconds <= 0 || sampleRate <= 0) {
        return [];
    }

    const totalFrames = Math.floor(durationSeconds * sampleRate);
    const segmentFrames = checkpointSegmentFrames(sampleRate, segmentSeconds);

    const checkpoints: number[] = [];
    for (let frame = segmentFrames; frame < totalFrames; frame += segmentFrames) {
        checkpoints.push(frame / sampleRate);
    }
    return checkpoints;
}
