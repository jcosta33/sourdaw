import { describe, expect, it } from 'vitest';

import { disarmWhenStopped } from '../listening/runner/captureSteps.ts';

/** A run state whose watch records whether it was disarmed. */
function armedState() {
    const watch = { stopped: false };
    const state = {
        calibration: null,
        loopBeats: null,
        watch: {
            assertHeld: () => undefined,
            stop: () => {
                watch.stopped = true;
            },
        },
    };
    return { state, watch };
}

describe('disarming the output watch after a loopback capture', () => {
    it('stops a rolling transport, then disarms once it reads as stopped', async () => {
        const { state, watch } = armedState();
        const playing = { value: true };

        await disarmWhenStopped(
            { state },
            {
                isPlaying: () => Promise.resolve(playing.value),
                pressStop: () => {
                    playing.value = false;
                    return Promise.resolve();
                },
            }
        );

        expect(watch.stopped).toBe(true);
        expect(state.watch).toBeNull();
    });

    it('keeps the watch armed when the transport cannot be read', async () => {
        const { state, watch } = armedState();

        await disarmWhenStopped(
            { state },
            { isPlaying: () => Promise.reject(new Error('page wedged')), pressStop: () => Promise.resolve() }
        );

        expect(watch.stopped).toBe(false);
        expect(state.watch).not.toBeNull();
    });

    it('keeps the watch armed when Stop fails', async () => {
        const { state, watch } = armedState();

        await disarmWhenStopped(
            { state },
            { isPlaying: () => Promise.resolve(true), pressStop: () => Promise.reject(new Error('Stop timed out')) }
        );

        expect(watch.stopped).toBe(false);
    });

    it('keeps the watch armed when the transport still rolls after Stop', async () => {
        const { state, watch } = armedState();

        await disarmWhenStopped(
            { state },
            { isPlaying: () => Promise.resolve(true), pressStop: () => Promise.resolve() }
        );

        expect(watch.stopped).toBe(false);
    });
});
