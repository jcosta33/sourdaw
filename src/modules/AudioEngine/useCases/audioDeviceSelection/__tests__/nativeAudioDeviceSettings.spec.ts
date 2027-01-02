import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultNativeAudioSettings,
    defaultNativeAudioSettingsState,
} from '../../../models/NativeAudioDeviceSettings';
import { nativeAudioSettingsStore } from '../../../stores/nativeAudioSettingsStore';
import { initNativeAudioSettings } from '../initNativeAudioSettings';
import { refreshNativeAudioDeviceState } from '../refreshNativeAudioDeviceState';
import { setNativeBufferFrames } from '../setNativeBufferFrames';
import { setNativeInputDevice } from '../setNativeInputDevice';
import { setNativeOutputDevice } from '../setNativeOutputDevice';
import { setNativeSampleRate } from '../setNativeSampleRate';

const mocks = vi.hoisted(() => ({
    isDesktopRuntime: vi.fn(() => true),
    listNativeAudioDevices: vi.fn(),
    getNativeAudioDeviceStatus: vi.fn(),
    getNativeAudioBufferStatus: vi.fn(),
    isNativeAudioHostUnavailable: vi.fn(() => false),
    setNativePreferredOutputDevice: vi.fn(),
    setNativePreferredInputDevice: vi.fn(),
    setNativePreferredBufferFrames: vi.fn(),
    setNativePreferredSampleRate: vi.fn(),
    readNativeAudioSettings: vi.fn(),
    writeNativeAudioSettings: vi.fn(),
    liveStatesCommit: vi.fn(),
    readExternalPluginStatesBeforeEngineRetire: vi.fn(),
    forgetRetiredPluginInstances: vi.fn(),
    notifyUser: vi.fn(),
    logger: { warn: vi.fn() },
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: () => mocks.isDesktopRuntime(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: mocks.logger,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/modules/PluginHost/useCases', () => ({
    readExternalPluginStatesBeforeEngineRetire: () => mocks.readExternalPluginStatesBeforeEngineRetire(),
    forgetRetiredPluginInstances: (ids: readonly string[]) => mocks.forgetRetiredPluginInstances(ids),
}));

vi.mock('../../../repositories/engineLifecycle/listNativeAudioDevices', () => ({
    listNativeAudioDevices: () => mocks.listNativeAudioDevices(),
}));

vi.mock('../../../repositories/engineLifecycle/getNativeAudioDeviceStatus', () => ({
    getNativeAudioDeviceStatus: () => mocks.getNativeAudioDeviceStatus(),
}));

vi.mock('../../../repositories/engineLifecycle/getNativeAudioBufferStatus', () => ({
    getNativeAudioBufferStatus: () => mocks.getNativeAudioBufferStatus(),
}));

vi.mock('../../../repositories/engineLifecycle/isNativeAudioHostUnavailable', () => ({
    isNativeAudioHostUnavailable: (error: unknown) => mocks.isNativeAudioHostUnavailable(error),
}));

vi.mock('../../../repositories/engineLifecycle/setNativePreferredOutputDevice', () => ({
    setNativePreferredOutputDevice: (device: unknown) => mocks.setNativePreferredOutputDevice(device),
}));

vi.mock('../../../repositories/engineLifecycle/setNativePreferredInputDevice', () => ({
    setNativePreferredInputDevice: (device: unknown) => mocks.setNativePreferredInputDevice(device),
}));

vi.mock('../../../repositories/engineLifecycle/setNativePreferredBufferFrames', () => ({
    setNativePreferredBufferFrames: (frames: unknown) => mocks.setNativePreferredBufferFrames(frames),
}));

vi.mock('../../../repositories/engineLifecycle/setNativePreferredSampleRate', () => ({
    setNativePreferredSampleRate: (rate: unknown) => mocks.setNativePreferredSampleRate(rate),
}));

vi.mock('../../../repositories/readNativeAudioSettings', () => ({
    readNativeAudioSettings: () => mocks.readNativeAudioSettings(),
}));

vi.mock('../../../repositories/writeNativeAudioSettings', () => ({
    writeNativeAudioSettings: (settings: unknown) => mocks.writeNativeAudioSettings(settings),
}));

describe('nativeAudioDeviceSettings use cases', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.isDesktopRuntime.mockReturnValue(true);
        mocks.isNativeAudioHostUnavailable.mockReturnValue(false);
        mocks.readNativeAudioSettings.mockReturnValue(defaultNativeAudioSettings);
        mocks.listNativeAudioDevices.mockResolvedValue({ outputs: [], inputs: [] });
        mocks.getNativeAudioDeviceStatus.mockResolvedValue(null);
        mocks.getNativeAudioBufferStatus.mockResolvedValue(null);
        mocks.readExternalPluginStatesBeforeEngineRetire.mockResolvedValue({
            commit: mocks.liveStatesCommit,
        });
        nativeAudioSettingsStore.set(defaultNativeAudioSettingsState);
    });

    it('refreshNativeAudioDeviceState skips off-desktop', async () => {
        mocks.isDesktopRuntime.mockReturnValue(false);

        await refreshNativeAudioDeviceState();

        expect(mocks.listNativeAudioDevices).not.toHaveBeenCalled();
    });

    it('refreshNativeAudioDeviceState populates store and clears loading when host is unavailable', async () => {
        const inventory = {
            outputs: [
                {
                    id: 'out-1',
                    name: 'Monitors',
                    isDefault: true,
                    supportedMinBufferFrames: 64,
                    supportedMaxBufferFrames: 1024,
                    supportedStepBufferFrames: 64,
                    supportedSampleRates: [48000],
                },
            ],
            inputs: [],
        };
        mocks.listNativeAudioDevices.mockResolvedValueOnce(inventory);

        await refreshNativeAudioDeviceState();

        expect(nativeAudioSettingsStore.value?.inventory).toEqual(inventory);
        expect(nativeAudioSettingsStore.value?.loading).toBe(false);
        expect(nativeAudioSettingsStore.value?.lastError).toBeNull();

        mocks.listNativeAudioDevices.mockRejectedValueOnce(new Error('host absent'));
        mocks.isNativeAudioHostUnavailable.mockReturnValueOnce(true);

        await refreshNativeAudioDeviceState();

        expect(nativeAudioSettingsStore.value?.loading).toBe(false);
        expect(nativeAudioSettingsStore.value?.lastError).toBeNull();
    });

    it('setNativeOutputDevice reads plugin states first, retires returned instances, persists, and refreshes', async () => {
        const callOrder: string[] = [];
        mocks.readExternalPluginStatesBeforeEngineRetire.mockImplementationOnce(async () => {
            callOrder.push('read-plugins');
            return { commit: mocks.liveStatesCommit };
        });
        mocks.setNativePreferredOutputDevice.mockImplementationOnce(async () => {
            callOrder.push('set-output');
            return { outcome: 'applied', retiredInstanceIds: ['p-1', 'p-2'], clockDriftWarning: null };
        });

        const result = await setNativeOutputDevice({ id: 'out-2', name: 'Headphones' });

        expect(result).toEqual({ ok: true, outcome: 'applied' });
        expect(callOrder).toEqual(['read-plugins', 'set-output']);
        expect(mocks.liveStatesCommit).toHaveBeenCalledWith(['p-1', 'p-2']);
        expect(mocks.forgetRetiredPluginInstances).toHaveBeenCalledWith(['p-1', 'p-2']);
        expect(mocks.writeNativeAudioSettings).toHaveBeenCalledWith({
            ...defaultNativeAudioSettings,
            outputDevice: { id: 'out-2', name: 'Headphones' },
        });
        expect(nativeAudioSettingsStore.value?.reconfiguring).toBe(false);
        expect(nativeAudioSettingsStore.value?.lastError).toBeNull();
    });

    it('refuses changes while recording without persisting to localStorage', async () => {
        mocks.setNativePreferredBufferFrames.mockResolvedValueOnce({
            outcome: 'refused-while-recording',
            requestedBufferFrames: 128,
            retiredInstanceIds: [],
        });

        const result = await setNativeBufferFrames(128);

        expect(result).toEqual({ ok: false, outcome: 'refused-while-recording' });
        expect(mocks.writeNativeAudioSettings).not.toHaveBeenCalled();
        expect(nativeAudioSettingsStore.value?.lastError).toContain('recording is active');
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('recording is active'), 'warning');
    });

    it('rejects invalid sample rates and input devices without persisting', async () => {
        mocks.setNativePreferredSampleRate.mockResolvedValueOnce({
            outcome: 'invalid-sample-rate',
            requestedSampleRate: 12345,
            retiredInstanceIds: [],
        });

        const rateResult = await setNativeSampleRate(12345);

        expect(rateResult).toEqual({ ok: false, outcome: 'invalid-sample-rate' });
        expect(mocks.writeNativeAudioSettings).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('sample rate'), 'error');

        mocks.setNativePreferredInputDevice.mockResolvedValueOnce({
            outcome: 'invalid-device-id',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });

        const inputResult = await setNativeInputDevice({ id: 'bad', name: null });

        expect(inputResult).toEqual({ ok: false, outcome: 'invalid-device-id' });
        expect(mocks.writeNativeAudioSettings).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('audio device is invalid'), 'error');
    });

    it('initNativeAudioSettings applies saved settings on desktop and warns on output fallback', async () => {
        const saved = {
            outputDevice: { id: 'out-usb', name: 'USB DAC' },
            inputDevice: { id: 'in-mic', name: 'Mic' },
            bufferFrames: 256,
            sampleRate: 48000,
        };
        mocks.readNativeAudioSettings.mockReturnValue(saved);
        mocks.setNativePreferredOutputDevice.mockResolvedValue({
            outcome: 'applied',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });
        mocks.setNativePreferredInputDevice.mockResolvedValue({
            outcome: 'applied',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });
        mocks.setNativePreferredBufferFrames.mockResolvedValue({
            outcome: 'applied',
            requestedBufferFrames: 256,
            retiredInstanceIds: [],
        });
        mocks.setNativePreferredSampleRate.mockResolvedValue({
            outcome: 'applied',
            requestedSampleRate: 48000,
            retiredInstanceIds: [],
        });
        mocks.getNativeAudioDeviceStatus.mockResolvedValue({
            running: true,
            requestedOutputDevice: saved.outputDevice,
            grantedOutputDeviceId: 'out-builtin',
            grantedOutputDeviceName: 'Built-in Speakers',
            outputFallbackNotice: {
                requestedDeviceId: 'out-usb',
                requestedDeviceName: 'USB DAC',
                grantedDeviceId: 'out-builtin',
                grantedDeviceName: 'Built-in Speakers',
                reason: 'device-missing',
            },
            requestedInputDevice: saved.inputDevice,
            clockDriftWarning: null,
            requestedSampleRate: 48000,
            grantedSampleRate: 48000,
            supportedSampleRates: [48000],
        });

        await initNativeAudioSettings();

        expect(mocks.setNativePreferredOutputDevice).toHaveBeenCalledWith(saved.outputDevice);
        expect(mocks.setNativePreferredInputDevice).toHaveBeenCalledWith(saved.inputDevice);
        expect(mocks.setNativePreferredBufferFrames).toHaveBeenCalledWith(256);
        expect(mocks.setNativePreferredSampleRate).toHaveBeenCalledWith(48000);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            expect.stringMatching(/USB DAC.*Built-in Speakers/),
            'warning'
        );
    });

    it('initNativeAudioSettings exits quietly when native host is unavailable', async () => {
        mocks.readNativeAudioSettings.mockReturnValue({
            ...defaultNativeAudioSettings,
            outputDevice: { id: 'out-usb', name: 'USB DAC' },
        });
        mocks.setNativePreferredOutputDevice.mockRejectedValueOnce(new Error('host absent'));
        mocks.isNativeAudioHostUnavailable.mockReturnValueOnce(true);

        await initNativeAudioSettings();

        expect(mocks.listNativeAudioDevices).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });
});
