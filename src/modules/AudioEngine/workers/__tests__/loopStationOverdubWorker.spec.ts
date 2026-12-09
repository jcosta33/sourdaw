import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    createOverdubPages,
    openOverdubPages,
    overdubControl,
    overdubPosition,
} from '../../models/LoopStationOverdubPages';
import { RECORDING_RING_CONTROL_BYTES } from '../../models/RecordingRingProtocol';

import type { OverdubPreviewInit } from '../../models/LoopStationOverdubPages';

describe('Loop Station live overdub worker readiness', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('waits for a real render quantum and reports when next-period PCM cannot arrive in time', async () => {
        vi.useFakeTimers();
        const self = {
            postMessage: vi.fn(),
            onmessage: null as ((event: { data: OverdubPreviewInit }) => void) | null,
        };
        vi.stubGlobal('self', self);
        await import('../loopStationOverdubWorker');

        const options = createOverdubPages(512, 1000);
        const { control, positions } = openOverdubPages(options);
        if (!self.onmessage) {
            throw new Error('The live worker did not install its message handler');
        }
        self.onmessage({
            data: {
                pages: options,
                capture: {
                    sab: new SharedArrayBuffer(RECORDING_RING_CONTROL_BYTES + 8),
                    channelCount: 2,
                    inputLatencySeconds: 0.005,
                },
                compensation: 500,
                baseLeft: new Float32Array(512),
                baseRight: new Float32Array(512),
                feedback: 0.5,
                fadeFrames: 0,
                sampleRate: 48_000,
            },
        });

        await vi.advanceTimersByTimeAsync(8);
        expect(self.postMessage).not.toHaveBeenCalled();
        positions[overdubPosition.renderReady] = 1100;
        Atomics.store(control, overdubControl.quantum, 128);
        await vi.advanceTimersByTimeAsync(4);
        expect(self.postMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'unavailable',
            reason: 'deadline-budget',
            frameBudget: 12,
            reserve: 576,
        });
    });
});
