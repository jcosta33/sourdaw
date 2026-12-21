import { afterEach, describe, expect, it, vi } from 'vitest';

import { fermenterStore, getFermenterState, setFermenterParam } from '../../stores/fermenterStore';
import { fermenterTelemetry, acquireFermenterTelemetry } from '../../stores/fermenterTelemetryStore';
import { resetFermenterForProject } from '../resetFermenterForProject';

describe('resetFermenterForProject', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('clears published and queued telemetry before a same-id successor publishes', () => {
        const frames: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        const runFrame = () => {
            const callback = frames.shift();
            expect(callback).toBeDefined();
            callback!(0);
        };
        const oldScope = new Float32Array([0.3, 0.6]);
        const old = acquireFermenterTelemetry('reused');
        old.publish({ peakL: 0.5, peakR: 0.7, scopeBuffer: oldScope });
        runFrame();
        expect(fermenterTelemetry.value?.reused).toEqual({ peakL: 0.5, peakR: 0.7, scopeBuffer: oldScope });
        old.publish({ peakL: 0.9, peakR: 0.8, scopeBuffer: new Float32Array([0.9]) });
        setFermenterParam('reused', 'filterCutoff', 1200);

        const observed: Array<[unknown, unknown]> = [];
        const observe = () => observed.push([fermenterStore.value, fermenterTelemetry.value]);
        const unsubscribePatch = fermenterStore.subscribe(observe);
        const unsubscribeTelemetry = fermenterTelemetry.subscribe(observe);
        resetFermenterForProject();
        expect(observed).toEqual([
            [{}, {}],
            [{}, {}],
        ]);
        unsubscribePatch();
        unsubscribeTelemetry();
        setFermenterParam('reused', 'filterCutoff', 3300);
        expect(getFermenterState('reused').patch.filterCutoff).toBe(3300);
        expect(fermenterTelemetry.value?.reused).toBeUndefined();
        runFrame();
        expect(fermenterTelemetry.value?.reused).toBeUndefined();

        const newScope = new Float32Array([0.1, -0.2]);
        acquireFermenterTelemetry('reused').publish({ peakL: 0.2, peakR: 0.4, scopeBuffer: newScope });
        runFrame();
        expect(fermenterTelemetry.value?.reused).toEqual({ peakL: 0.2, peakR: 0.4, scopeBuffer: newScope });
        expect(fermenterStore.value?.reused?.patch.filterCutoff).toBe(3300);
    });

    it('publishes a fresh frame queued after reset on the already scheduled callback', () => {
        const frames: FrameRequestCallback[] = [];
        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
            frames.push(callback);
            return frames.length;
        });
        acquireFermenterTelemetry('reused').publish({ peakL: 0.9, peakR: 0.8, scopeBuffer: new Float32Array([1]) });
        resetFermenterForProject();
        const fresh = new Float32Array([0.4]);
        acquireFermenterTelemetry('reused').publish({ peakL: 0.2, peakR: 0.3, scopeBuffer: fresh });
        expect(frames).toHaveLength(1);
        frames[0]!(0);
        expect(fermenterTelemetry.value?.reused).toEqual({ peakL: 0.2, peakR: 0.3, scopeBuffer: fresh });
    });
});
