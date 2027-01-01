import { beforeEach, describe, expect, it } from 'vitest';

import {
    acquireFermenterTelemetry,
    fermenterTelemetry,
    resetFermenterTelemetry,
    selectFermenterActiveVoiceCount,
    updateNativeFermenterTelemetry,
} from '../fermenterTelemetryStore';

async function flushPendingFrame(): Promise<void> {
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
            resolve();
        });
    });
}

function telemetry(peakL: number, activeVoices: number, scopeBuffer = new Float32Array([peakL])) {
    return { peakL, peakR: peakL / 2, scopeBuffer, activeVoices };
}

describe('fermenterTelemetryStore native source arbitration', () => {
    beforeEach(() => {
        resetFermenterTelemetry();
    });

    it('shows the native reading over the web lease reading while both publish', async () => {
        const lease = acquireFermenterTelemetry('d-ferm');
        lease.publish(telemetry(0.2, 2));
        await flushPendingFrame();

        const native = telemetry(0.9, 5);
        updateNativeFermenterTelemetry({ 'd-ferm': native });

        expect(fermenterTelemetry.value?.['d-ferm']).toBe(native);

        lease.publish(telemetry(0.3, 3));
        await flushPendingFrame();

        expect(fermenterTelemetry.value?.['d-ferm']).toBe(native);
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'd-ferm')).toBe(5);
    });

    it('reveals the latest web reading when the native source clears', async () => {
        const lease = acquireFermenterTelemetry('d-ferm');
        lease.publish(telemetry(0.2, 2));
        await flushPendingFrame();

        updateNativeFermenterTelemetry({ 'd-ferm': telemetry(0.9, 5) });
        const latestWeb = telemetry(0.4, 4);
        lease.publish(latestWeb);
        await flushPendingFrame();
        expect(fermenterTelemetry.value?.['d-ferm']?.peakL).toBe(0.9);

        updateNativeFermenterTelemetry({});

        expect(fermenterTelemetry.value?.['d-ferm']).toBe(latestWeb);
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'd-ferm')).toBe(4);
    });

    it('removes a device when the native source clears and web has no reading', () => {
        updateNativeFermenterTelemetry({ 'd-ferm': telemetry(0.9, 5) });
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'd-ferm')).toBe(5);

        updateNativeFermenterTelemetry({});

        expect(fermenterTelemetry.value).not.toHaveProperty('d-ferm');
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'd-ferm')).toBeUndefined();
    });

    it('replaces the whole native source, dropping devices absent from the new map', () => {
        updateNativeFermenterTelemetry({
            'd-a': telemetry(0.1, 1),
            'd-b': telemetry(0.2, 2),
        });

        updateNativeFermenterTelemetry({ 'd-b': telemetry(0.8, 8) });

        expect(fermenterTelemetry.value).not.toHaveProperty('d-a');
        expect(fermenterTelemetry.value?.['d-b']?.peakL).toBe(0.8);
        expect(selectFermenterActiveVoiceCount(fermenterTelemetry.value, 'd-b')).toBe(8);
    });

    it('keeps web and native readings independent per device', async () => {
        const lease = acquireFermenterTelemetry('d-web');
        lease.publish(telemetry(0.3, 3));
        await flushPendingFrame();

        updateNativeFermenterTelemetry({ 'd-native': telemetry(0.7, 7) });

        expect(fermenterTelemetry.value?.['d-web']?.peakL).toBe(0.3);
        expect(fermenterTelemetry.value?.['d-native']?.peakL).toBe(0.7);

        updateNativeFermenterTelemetry({});

        expect(fermenterTelemetry.value?.['d-web']?.peakL).toBe(0.3);
        expect(fermenterTelemetry.value).not.toHaveProperty('d-native');
    });

    it('keeps a native reading through web lease acquisition and release', () => {
        const native = telemetry(0.9, 5);
        updateNativeFermenterTelemetry({ 'd-ferm': native });

        const lease = acquireFermenterTelemetry('d-ferm');
        lease.publish(telemetry(0.2, 2));
        expect(fermenterTelemetry.value?.['d-ferm']).toBe(native);

        lease.release();

        expect(fermenterTelemetry.value?.['d-ferm']).toBe(native);
    });

    it('clears both sources on reset', async () => {
        const lease = acquireFermenterTelemetry('d-web');
        lease.publish(telemetry(0.3, 3));
        await flushPendingFrame();
        updateNativeFermenterTelemetry({ 'd-native': telemetry(0.7, 7) });

        resetFermenterTelemetry();

        expect(fermenterTelemetry.value).toEqual({});
    });
});
