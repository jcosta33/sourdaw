import { type ScheduleCall } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';

import { checkpointSegmentFrames } from './checkpointSegmentFrames';

/**
 * Where on the grid a voice is created: the middle of a window, not its edge.
 * The grid's window is one `renderInSegments` checkpoint segment, which is a
 * whole number of 128-frame quanta but not always a whole second (44 160
 * frames at 44.1 kHz). Checkpoints therefore sit at whole multiples of the
 * window, and a context rejects a second suspend on the same render quantum; a
 * creation suspend on a checkpoint quantum would cost the render a cancel and
 * progress point. Half a window off the checkpoints keeps them apart at every
 * supported sample rate, where a grid of whole seconds drifts onto them.
 */
const VOICE_CREATION_GRID_OFFSET = 0.5;

/**
 * When a voice that starts at `startTime` is created: the one grid point in
 * `[startTime - 1.5 W, startTime - 0.5 W)`, so a voice exists at least half a
 * window before it sounds and at most one and a half. A result at or before 0
 * means the voice is created up front, as it was before deferral.
 */
function voiceCreationTime(startTime: number, windowSeconds: number): number {
    // An exact window multiple can divide to k + epsilon in floating point; keep
    // it in its own window so it still gets that window's last creation point.
    return (Math.ceil(startTime / windowSeconds - 1e-9) - 1 - VOICE_CREATION_GRID_OFFSET) * windowSeconds;
}

/**
 * Defers building a built-in voice until just ahead of its start. Chromium
 * processes every connected node on every render quantum, including a source
 * that has not started yet, so building every voice of a song before the render
 * begins makes each quantum pay for all of them; building a voice shortly
 * before its start keeps only the voices near the playhead connected. `create`
 * still receives the voice's original absolute start, so only the moment its
 * nodes are built moves, not what they play. Without a frame scheduler, or
 * when the creation time is not after the render's start, the voice is built
 * at once.
 *
 * The grid's window is one checkpoint segment of `renderInSegments` at
 * `sampleRate`. A voice that starts inside the render also has its creation
 * time inside it, half a window or more earlier, so it never reaches the
 * scheduler's past-the-end fallback, which would run the call at once.
 */
export function deferOfflineVoiceCreation(
    scheduleFrame: ScheduleCall | undefined,
    sampleRate: number
): (startTime: number, create: () => void) => void {
    const windowSeconds = checkpointSegmentFrames(sampleRate) / sampleRate;
    return (startTime, create) => {
        const creationTime = voiceCreationTime(startTime, windowSeconds);
        if (!scheduleFrame || creationTime <= 0) {
            create();
            return;
        }
        scheduleFrame(creationTime, create);
    };
}
