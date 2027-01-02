import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultNativeAudioSettings } from '../../models/NativeAudioDeviceSettings';
import { readNativeAudioSettings } from '../readNativeAudioSettings';
import { writeNativeAudioSettings } from '../writeNativeAudioSettings';

const mocks = vi.hoisted(() => ({
    logger: { warn: vi.fn() },
    reportStorageFullOnce: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mocks.logger,
}));

vi.mock('#/infra/store/storage/storageFullNotice', () => ({
    reportStorageFullOnce: () => mocks.reportStorageFullOnce(),
}));

const STORAGE_KEY = 'sourdaw-native-audio-settings';

describe('nativeAudioSettingsStorage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
    });

    it('returns default settings when storage has no entry', () => {
        expect(readNativeAudioSettings()).toEqual(defaultNativeAudioSettings);
    });

    it('round-trips valid native audio settings through localStorage', () => {
        const settings = {
            outputDevice: { id: 'coreaudio:out-1', name: 'Apollo Twin' },
            inputDevice: { id: 'coreaudio:in-1', name: 'Built-in Mic' },
            bufferFrames: 128,
            sampleRate: 48000,
        };

        writeNativeAudioSettings(settings);

        expect(readNativeAudioSettings()).toEqual(settings);
    });

    it('reads fresh from storage across independent calls and falls back to defaults on corrupt JSON', () => {
        localStorage.setItem(STORAGE_KEY, '{not valid json');

        expect(readNativeAudioSettings()).toEqual(defaultNativeAudioSettings);

        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
                outputDevice: { id: 'out-fresh', name: 'Fresh Monitors' },
                inputDevice: null,
                bufferFrames: 256,
                sampleRate: 48000,
            })
        );

        expect(readNativeAudioSettings()).toEqual({
            outputDevice: { id: 'out-fresh', name: 'Fresh Monitors' },
            inputDevice: null,
            bufferFrames: 256,
            sampleRate: 48000,
        });
    });

    it('sanitizes invalid fields while keeping valid sibling fields', () => {
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
                outputDevice: { id: 'out-1', name: 'Speakers' },
                inputDevice: { id: '', name: 'Blank' },
                bufferFrames: 0,
                sampleRate: 96000,
            })
        );

        expect(readNativeAudioSettings()).toEqual({
            outputDevice: { id: 'out-1', name: 'Speakers' },
            inputDevice: null,
            bufferFrames: null,
            sampleRate: 96000,
        });
    });

    it('logs a warning and reports storage full without throwing when localStorage.setItem fails', () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('QuotaExceededError');
        });

        expect(() => writeNativeAudioSettings(defaultNativeAudioSettings)).not.toThrow();
        expect(mocks.logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Dropped a write to "sourdaw-native-audio-settings"'),
            expect.anything()
        );
        expect(mocks.reportStorageFullOnce).toHaveBeenCalledOnce();
    });
});
