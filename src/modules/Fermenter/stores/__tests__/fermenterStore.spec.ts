import { setFermenterTelemetry } from '../../__tests__/telemetryFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH } from '../../models/FermenterPatch';
import {
    fermenterStore,
    getFermenterState,
    loadFermenterPatch,
    setFermenterParam,
    setFermenterUiLevel,
} from '../fermenterStore';
import {
    acquireFermenterTelemetry,
    fermenterTelemetry,
    resetFermenterTelemetry,
    selectFermenterActiveVoiceCount,
} from '../fermenterTelemetryStore';
import { fermenterStore as barrelFermenterStore } from '../index';

async function flushPendingFrame(): Promise<void> {
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
            resolve();
        });
    });
}

describe('fermenterStore', () => {
    beforeEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        fermenterStore.set({});
    });

    it('should return default state for a deviceId with no stored instance', () => {
        const state = getFermenterState('unknown-device');

        expect(state.patch).toEqual(DEFAULT_PATCH);
        expect(state.activeVoices).toBe(0);
        expect(state.engineReady).toBe(false);
        expect(state.uiLevel).toBe(2);
    });

    it('should set a single patch param for a device without disturbing other devices', () => {
        setFermenterParam('device-a', 'filterCutoff', 1200);
        setFermenterParam('device-b', 'filterCutoff', 900);

        expect(getFermenterState('device-a').patch.filterCutoff).toBe(1200);
        expect(getFermenterState('device-b').patch.filterCutoff).toBe(900);
        // Untouched fields keep their default values.
        expect(getFermenterState('device-a').patch.filterResonance).toBe(DEFAULT_PATCH.filterResonance);
    });

    it('should accumulate multiple param writes onto the same device patch', () => {
        setFermenterParam('device-a', 'filterCutoff', 1200);
        setFermenterParam('device-a', 'masterGain', 0.5);

        const patch = getFermenterState('device-a').patch;
        expect(patch.filterCutoff).toBe(1200);
        expect(patch.masterGain).toBe(0.5);
    });

    it('should set the UI level for a device while preserving its patch', () => {
        setFermenterParam('device-a', 'filterCutoff', 1200);

        setFermenterUiLevel('device-a', 4);

        const state = getFermenterState('device-a');
        expect(state.uiLevel).toBe(4);
        expect(state.patch.filterCutoff).toBe(1200);
    });

    it('should replace the whole patch on load while preserving non-patch state', () => {
        setFermenterParam('device-a', 'filterCutoff', 1200);
        fermenterStore.set({
            ...(fermenterStore.value ?? {}),
            'device-a': { ...getFermenterState('device-a'), activeVoices: 3, engineReady: true },
        });

        loadFermenterPatch('device-a', { ...DEFAULT_PATCH, name: 'Loaded Patch', filterCutoff: 7000 });

        const state = getFermenterState('device-a');
        expect(state.patch.name).toBe('Loaded Patch');
        expect(state.patch.filterCutoff).toBe(7000);
        expect(state.activeVoices).toBe(3);
        expect(state.engineReady).toBe(true);
    });

    it('does not notify patch subscribers for telemetry frames while patch writes still notify', async () => {
        const listener = vi.fn();
        const unsubscribe = fermenterStore.subscribe(listener);
        setFermenterParam('device-a', 'filterCutoff', 3300);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(getFermenterState('device-a').patch.filterCutoff).toBe(3300);
        listener.mockClear();

        setFermenterTelemetry('device-a', 0.5, 0.4, new Float32Array([0.2]));
        await flushPendingFrame();

        expect(listener).not.toHaveBeenCalled();
        expect(fermenterStore.value?.['device-a']).not.toHaveProperty('peakL');
        expect(fermenterStore.value?.['device-a']).not.toHaveProperty('scopeBuffer');
        expect(fermenterTelemetry).not.toHaveProperty('set');
        expect(fermenterTelemetry.value?.['device-a']).not.toHaveProperty('patch');
        unsubscribe();
    });

    it('should batch telemetry updates and apply peak levels and scope buffer on the next frame', async () => {
        const scopeBuffer = new Float32Array([0.1, 0.2, 0.3]);

        setFermenterTelemetry('device-frame', 0.6, 0.4, scopeBuffer);

        // Before the animation frame fires, the store has not been updated yet.
        expect(fermenterTelemetry.value?.['device-frame']).toBeUndefined();

        await flushPendingFrame();

        const state = fermenterTelemetry.value!['device-frame']!;
        expect(state.peakL).toBe(0.6);
        expect(state.peakR).toBe(0.4);
        expect(state.scopeBuffer).toBe(scopeBuffer);
    });

    it('should coalesce multiple telemetry writes for the same device into the latest values', async () => {
        const listener = vi.fn();
        const unsubscribe = fermenterTelemetry.subscribe(listener);
        setFermenterTelemetry('device-a', 0.1, 0.1, new Float32Array([0]));
        setFermenterTelemetry('device-a', 0.9, 0.8, new Float32Array([1]));

        await flushPendingFrame();

        const state = fermenterTelemetry.value!['device-a']!;
        expect(state.peakL).toBe(0.9);
        expect(state.peakR).toBe(0.8);
        expect(state.scopeBuffer).toEqual(new Float32Array([1]));
        expect(listener).toHaveBeenCalledTimes(1);
        unsubscribe();
    });

    it('should apply queued telemetry independently per device', async () => {
        setFermenterTelemetry('device-a', 0.2, 0.3, new Float32Array([1]));
        setFermenterTelemetry('device-b', 0.7, 0.6, new Float32Array([2]));

        await flushPendingFrame();

        expect(fermenterTelemetry.value?.['device-a']?.peakL).toBe(0.2);
        expect(fermenterTelemetry.value?.['device-b']?.peakL).toBe(0.7);
        expect(fermenterStore.value).not.toHaveProperty('device-a');
        expect(fermenterStore.value).not.toHaveProperty('device-b');
    });

    it('should preserve the device patch when applying a telemetry update', async () => {
        setFermenterParam('device-a', 'filterCutoff', 3300);

        setFermenterTelemetry('device-a', 0.5, 0.5, new Float32Array([0.5]));
        await flushPendingFrame();

        expect(getFermenterState('device-a').patch.filterCutoff).toBe(3300);
    });

    it('keeps voice counts independent and rejects retired, replaced and reset publishers', async () => {
        resetFermenterTelemetry();
        const old = acquireFermenterTelemetry('a');
        const b = acquireFermenterTelemetry('b');
        const frame = (activeVoices: number) => ({ peakL: 0, peakR: 0, scopeBuffer: new Float32Array(), activeVoices });
        old.publish(frame(2));
        b.publish(frame(1));
        await flushPendingFrame();
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'a')).toBe(2);
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'b')).toBe(1);
        old.publish(frame(9));
        const next = acquireFermenterTelemetry('a');
        old.release();
        old.publish(frame(8));
        await flushPendingFrame();
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'a')).toBeUndefined();
        next.publish(frame(0));
        old.publish(frame(8));
        await flushPendingFrame();
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'a')).toBe(0);
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'b')).toBe(1);
        next.publish(frame(3));
        resetFermenterTelemetry();
        next.publish(frame(4));
        b.publish(frame(4));
        await flushPendingFrame();
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'a')).toBeUndefined();
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'b')).toBeUndefined();
        expect(selectFermenterActiveVoiceCount(null, 'a')).toBeUndefined();
    });

    it('should re-export the patch store from the stores barrel', () => {
        expect(barrelFermenterStore).toBe(fermenterStore);
    });
});
