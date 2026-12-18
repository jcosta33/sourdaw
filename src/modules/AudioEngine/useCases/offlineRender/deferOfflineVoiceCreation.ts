import { type ScheduleCall } from '../../repositories/offlineScheduler/makeOfflineFrameScheduler';

/**
 * Width of the grid built-in voices are created on. Chromium processes every
 * connected node on every render quantum, including a source that has not
 * started yet, so building every voice of a song before the render begins makes
 * each quantum pay for all of them. Building a voice shortly before its start
 * keeps only the voices near the playhead connected.
 */
const VOICE_CREATION_WINDOW_SECONDS = 1;

/**
 * Where on the grid a voice is created: the middle of a window, not its edge.
 * `renderInSegments` checkpoints at whole seconds ({@link RENDER_SEGMENT_SECONDS}),
 * and a context rejects a second suspend on the same render quantum; a
 * creation suspend on a checkpoint quantum would cost the render a cancel and
 * progress point. Half a window off the whole seconds keeps them apart.
 */
const VOICE_CREATION_GRID_OFFSET = 0.5;

/**
 * When a voice that starts at `startTime` is created: the one grid point in
 * `[startTime - 1.5 W, startTime - 0.5 W)`, so a voice exists at least half a
 * window before it sounds and at most one and a half. A result at or before 0
 * means the voice is created up front, as it was before deferral.
 */
function voiceCreationTime(startTime: number): number {
    const window = VOICE_CREATION_WINDOW_SECONDS;
    return (Math.ceil(startTime / window) - 1 - VOICE_CREATION_GRID_OFFSET) * window;
}

/**
 * Defers building a built-in voice until just ahead of its start. `create`
 * still receives the voice's original absolute start, so only the moment its
 * nodes are built moves, not what they play. Without a frame scheduler, or
 * when the creation time is not after the render's start, the voice is built
 * at once.
 *
 * A voice that starts inside the render also has its creation time inside it,
 * half a window or more earlier, so it never reaches the scheduler's
 * past-the-end fallback, which would run the call at once.
 */
export function deferOfflineVoiceCreation(
    scheduleFrame: ScheduleCall | undefined
): (startTime: number, create: () => void) => void {
    return (startTime, create) => {
        const creationTime = voiceCreationTime(startTime);
        if (!scheduleFrame || creationTime <= 0) {
            create();
            return;
        }
        scheduleFrame(creationTime, create);
    };
}
