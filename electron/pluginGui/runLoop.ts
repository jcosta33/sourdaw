import type { EditorRunLoopPump } from './types.js';

/**
 * How often the run loop is pumped while an editor is open.
 *
 * A plugin's X11 handlers and timers are dispatched from here, so this is the
 * granularity of its own animation and input handling; a frame at 60 Hz is what
 * the plugin would get from a native host's loop.
 */
const RUN_LOOP_INTERVAL_MS = 16;

/**
 * Whether this platform's hosted formats need the host to drive their run loop.
 *
 * VST3 defines `IRunLoop` for Linux alone; every other platform's plugins are
 * dispatched by the OS toolkit the shell already runs.
 */
export const needsEditorRunLoopPump = (): boolean => process.platform === 'linux';

/** An idempotent interval pump: repeated starts keep the one timer. */
export const createIntervalRunLoopPump = (
    service: () => void,
    interval: number = RUN_LOOP_INTERVAL_MS
): EditorRunLoopPump => {
    let timer: ReturnType<typeof setInterval> | undefined;
    return {
        start: () => {
            timer ??= setInterval(service, interval);
        },
        stop: () => {
            if (timer === undefined) {
                return;
            }
            clearInterval(timer);
            timer = undefined;
        },
    };
};
