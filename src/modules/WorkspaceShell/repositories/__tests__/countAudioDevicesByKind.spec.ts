import { afterEach, describe, expect, it, vi } from 'vitest';

import { countAudioDevicesByKind } from '../countAudioDevicesByKind';

describe('countAudioDevicesByKind', () => {
    let originalMediaDevices: PropertyDescriptor | undefined;

    afterEach(() => {
        if (originalMediaDevices !== undefined) {
            Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
        } else {
            Reflect.deleteProperty(navigator, 'mediaDevices');
        }
        vi.restoreAllMocks();
    });

    it('counts audioinput and audiooutput devices without returning personal device labels', async () => {
        originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
        const enumerateDevices = vi.fn(async () => [
            { kind: 'audioinput', label: "Anna's AirPods Mic", deviceId: 'in-1' },
            { kind: 'audioinput', label: 'Built-in Mic', deviceId: 'in-2' },
            { kind: 'audiooutput', label: "Anna's AirPods Output", deviceId: 'out-1' },
            { kind: 'videoinput', label: 'FaceTime Camera', deviceId: 'vid-1' },
        ]);
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { enumerateDevices },
        });

        const result = await countAudioDevicesByKind();

        expect(result).toEqual({ inputs: 2, outputs: 1 });
        expect(JSON.stringify(result)).not.toContain('AirPods');
        expect(JSON.stringify(result)).not.toContain('FaceTime');
    });

    it('returns null when mediaDevices is unavailable or enumerateDevices rejects', async () => {
        originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
        await expect(countAudioDevicesByKind()).resolves.toBeNull();

        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { enumerateDevices: vi.fn(async () => Promise.reject(new Error('denied'))) },
        });
        await expect(countAudioDevicesByKind()).resolves.toBeNull();
    });
});
