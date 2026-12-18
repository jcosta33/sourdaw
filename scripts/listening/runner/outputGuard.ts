import { BLACKHOLE_DEVICE, readDefaultDevice } from './audioDevices';
import { HarnessError } from './harnessError';

const POLL_INTERVAL_MS = 250;

export type OutputWatch = {
    /** Throws when the default output left the expected device since the watch began. */
    assertHeld: () => void;
    stop: () => void;
};

/**
 * Polls the default output every 250 ms while audio is playing or captured. A change
 * calls `onTrip` once with the observed device, at the next poll (so within 250 ms), and
 * every later `assertHeld` throws. What `onTrip` does is the caller's: the runner kills the app.
 */
export function watchOutput(
    onTrip: (observed: string) => void,
    expected = BLACKHOLE_DEVICE,
    read: () => string = () => readDefaultDevice('output')
): OutputWatch {
    let tripped: string | null = null;
    const check = (): void => {
        if (tripped !== null) {
            return;
        }
        let observed: string;
        try {
            observed = read();
        } catch (error) {
            observed = `unreadable (${error instanceof Error ? error.message : String(error)})`;
        }
        if (observed !== expected) {
            tripped = observed;
            onTrip(observed);
        }
    };
    const timer = setInterval(check, POLL_INTERVAL_MS);
    return {
        assertHeld: () => {
            check();
            if (tripped !== null) {
                throw new HarnessError(
                    `The default output changed to "${tripped}" during playback; expected "${expected}". Transport stopped.`
                );
            }
        },
        stop: () => clearInterval(timer),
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
