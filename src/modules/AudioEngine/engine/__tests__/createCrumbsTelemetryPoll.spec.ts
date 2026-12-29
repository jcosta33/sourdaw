import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCrumbsTelemetryPoll } from '../createCrumbsTelemetryPoll';
import { CRUMBS_IDX, TELEMETRY_SEQ_IDX } from '../telemetryAllocator';

describe('Crumbs live telemetry polling', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('clears on native takeover and waits for a fresh settled Web reading on return', () => {
        let nextFrame: FrameRequestCallback | undefined;
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            nextFrame = callback;
            return 1;
        });
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        const tick = () => {
            const callback = nextFrame;
            if (!callback) {
                throw new Error('No frame scheduled');
            }
            nextFrame = undefined;
            callback(0);
        };
        let native = false;
        const lease = {
            isCurrent: () => true,
            isNativeOwned: () => native,
            publish: vi.fn(),
            clear: vi.fn(),
            release: vi.fn(),
        };
        let view: Float32Array | undefined;
        let seq: Int32Array | undefined;
        const port = {
            postMessage: (message: { sab: SharedArrayBuffer }) => {
                view = new Float32Array(message.sab);
                seq = new Int32Array(message.sab);
            },
        };
        const stop = createCrumbsTelemetryPoll(port as MessagePort, lease);
        if (!view || !seq) {
            throw new Error('No telemetry slot');
        }
        const publish = (generation: number, voices: number) => {
            if (!view || !seq) {
                throw new Error('No telemetry slot');
            }
            view[CRUMBS_IDX.activeVoices] = voices + 1;
            view[CRUMBS_IDX.peakLeft] = 0.5;
            view[CRUMBS_IDX.peakRight] = 0.25;
            Atomics.store(seq, TELEMETRY_SEQ_IDX, generation);
        };
        publish(2, 2);
        tick();
        tick();
        expect(lease.publish).toHaveBeenCalledExactlyOnceWith({ activeVoices: 2, peakLeft: 0.5, peakRight: 0.25 });
        native = true;
        tick();
        tick();
        expect(lease.clear).toHaveBeenCalledOnce();
        native = false;
        tick();
        tick();
        expect(lease.publish).toHaveBeenCalledOnce();
        publish(3, 1);
        tick();
        expect(lease.publish).toHaveBeenCalledOnce();
        publish(4, 1);
        tick();
        expect(lease.publish).toHaveBeenLastCalledWith({ activeVoices: 1, peakLeft: 0.5, peakRight: 0.25 });
        stop();
        expect(lease.release).toHaveBeenCalledOnce();
    });
});
