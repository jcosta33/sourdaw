import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { setFermenterTelemetry } from '../../../__tests__/telemetryFixture';
import { setFermenterParam } from '../../../stores/fermenterStore';
import {
    acquireFermenterTelemetry,
    fermenterTelemetry,
    resetFermenterTelemetry,
} from '../../../stores/fermenterTelemetryStore';
import { useFermenterActiveVoiceCount, useFermenterBuffer, useFermenterPeaks } from '../useFermenterTelemetry';

async function frame() {
    await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
}

describe('Fermenter telemetry hooks', () => {
    it('selects live voice counts independently of unrelated telemetry', async () => {
        resetFermenterTelemetry();
        const a = acquireFermenterTelemetry('voice-a');
        const b = acquireFermenterTelemetry('voice-b');
        const renders = vi.fn();
        const first = renderHook(() => {
            renders();
            return useFermenterActiveVoiceCount('voice-a');
        });
        const second = renderHook(() => useFermenterActiveVoiceCount('voice-b'));
        expect(first.result.current).toBeUndefined();
        expect(second.result.current).toBeUndefined();
        a.publish({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices: 0 });
        b.publish({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices: 2 });
        await frame();
        expect(first.result.current).toBe(0);
        expect(second.result.current).toBe(2);
        renders.mockClear();
        a.publish({ peakL: 0.8, peakR: 0.7, scopeBuffer: new Float32Array([1]), activeVoices: 0 });
        await frame();
        expect(renders).not.toHaveBeenCalled();
        a.publish({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices: 1 });
        await frame();
        expect(first.result.current).toBe(1);
        expect(second.result.current).toBe(2);
        act(() => a.release());
        expect(first.result.current).toBeUndefined();
        expect(second.result.current).toBe(2);
        act(() => b.release());
        first.unmount();
        second.unmount();
        resetFermenterTelemetry();
    });

    it('selects each device, ignores unrelated changes, rebinds and unsubscribes', async () => {
        const dispose = vi.fn();
        const notified = vi.fn();
        const originalSubscribe = fermenterTelemetry.subscribeReact;
        const subscribe = vi.spyOn(fermenterTelemetry, 'subscribeReact').mockImplementation((listener) => {
            const unsubscribe = originalSubscribe(() => {
                notified();
                listener();
            });
            return () => {
                dispose();
                unsubscribe();
            };
        });
        const peaks = renderHook(({ id }) => useFermenterPeaks(id), { initialProps: { id: 'hook-a' } });
        const scope = renderHook(({ id }) => useFermenterBuffer(id), { initialProps: { id: 'hook-a' } });
        expect(peaks.result.current).toEqual({ peakL: 0, peakR: 0 });
        expect(scope.result.current).toBeNull();
        const first = new Float32Array([1]);
        setFermenterTelemetry('hook-a', 0.2, 0.7, first);
        setFermenterTelemetry('hook-b', 0.8, 0.1, new Float32Array([2]));
        await frame();
        expect(notified).toHaveBeenCalled();
        expect(peaks.result.current).toEqual({ peakL: 0.2, peakR: 0.7 });
        expect(scope.result.current).toBe(first);
        const selectedPeaks = peaks.result.current;
        act(() => setFermenterParam('hook-a', 'filterCutoff', 1234));
        setFermenterTelemetry('hook-b', 0.9, 0.3, new Float32Array([3]));
        await frame();
        expect(peaks.result.current).toBe(selectedPeaks);
        expect(scope.result.current).toBe(first);
        const next = new Float32Array([4]);
        setFermenterTelemetry('hook-a', 0.2, 0.7, next);
        await frame();
        expect(peaks.result.current).toBe(selectedPeaks);
        expect(scope.result.current).toBe(next);
        setFermenterTelemetry('hook-a', 0.3, 0.7, next);
        await frame();
        expect(peaks.result.current).toEqual({ peakL: 0.3, peakR: 0.7 });
        expect(scope.result.current).toBe(next);
        setFermenterTelemetry('hook-a', 0.3, 0.4, next);
        await frame();
        expect(peaks.result.current).toEqual({ peakL: 0.3, peakR: 0.4 });
        expect(scope.result.current).toBe(next);
        peaks.rerender({ id: 'hook-b' });
        scope.rerender({ id: 'hook-b' });
        expect(peaks.result.current).toEqual({ peakL: 0.9, peakR: 0.3 });
        expect(scope.result.current).toEqual(new Float32Array([3]));
        peaks.unmount();
        scope.unmount();
        expect(dispose).toHaveBeenCalledTimes(2);
        notified.mockClear();
        setFermenterTelemetry('hook-b', 0.6, 0.5, new Float32Array([5]));
        await frame();
        expect(notified).not.toHaveBeenCalled();
        subscribe.mockRestore();
    });
});
