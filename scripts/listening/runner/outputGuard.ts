import { BLACKHOLE_DEVICE, readDefaultDevice, readDefaultDeviceAsync } from './audioDevices';
import { HarnessError } from './harnessError';

const POLL_INTERVAL_MS = 250;

export type OutputWatch = {
    /** Throws when the default output left the expected device since the watch began. */
    assertHeld: () => void;
    stop: () => void;
};

/**
 * Polls the default output every 250 ms, from before the app is launched until its tree is
 * confirmed stopped (`runLive` is the only caller of `stop`). The read is asynchronous and
 * never overlaps the previous one: a blocking read stalled the runner's event loop for about
 * 60 ms per poll and Playwright's Electron launch handshake timed out. A change calls `onTrip`
 * once with the observed device, within one poll plus the read, and every later `assertHeld`
 * throws. A read that resolves after `stop` is ignored. What `onTrip` does is the caller's:
 * the runner kills the app.
 */
export function watchOutput(
    onTrip: (observed: string) => void,
    expected = BLACKHOLE_DEVICE,
    read: () => Promise<string> = () => readDefaultDeviceAsync('output')
): OutputWatch {
    const state: { tripped: string | null; reading: boolean; stopped: boolean } = {
        tripped: null,
        reading: false,
        stopped: false,
    };
    const settle = (observed: string): void => {
        state.reading = false;
        if (state.stopped || state.tripped !== null || observed === expected) {
            return;
        }
        state.tripped = observed;
        onTrip(observed);
    };
    const poll = (): void => {
        if (state.stopped || state.reading || state.tripped !== null) {
            return;
        }
        state.reading = true;
        read().then(settle, (error: unknown) => {
            settle(`unreadable (${error instanceof Error ? error.message : String(error)})`);
        });
    };
    const timer = setInterval(poll, POLL_INTERVAL_MS);
    // A watch left armed after an unconfirmed stop keeps polling, but must not keep the process alive.
    timer.unref();
    return {
        assertHeld: () => {
            const { tripped } = state;
            if (tripped !== null) {
                throw new HarnessError(
                    `The default output changed to "${tripped}" during the run; expected "${expected}". The app was killed.`
                );
            }
        },
        stop: () => {
            state.stopped = true;
            clearInterval(timer);
        },
    };
}

/** Throws unless the default output is BlackHole right now. */
export function assertOutputIsBlackHole(read: () => string = () => readDefaultDevice('output')): string {
    const observed = read();
    if (observed !== BLACKHOLE_DEVICE) {
        throw new HarnessError(`Default output is "${observed}", expected "${BLACKHOLE_DEVICE}".`);
    }
    return observed;
}
