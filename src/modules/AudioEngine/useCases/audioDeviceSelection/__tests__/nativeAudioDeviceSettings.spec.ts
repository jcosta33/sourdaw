import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultNativeAudioSettings, defaultNativeAudioSettingsState } from '../../../models/NativeAudioDeviceSettings';
import { nativeAudioSettingsStore } from '../../../stores/nativeAudioSettingsStore';
import { defaultNativeEngineRearmState, nativeEngineRearmStore } from '../../../stores/nativeEngineRearmStore';
import { engineAttachmentTracking } from '../../livePlayback/engineAttachmentTracking';
import { nativeLiveGraphSession } from '../../livePlayback/nativeLiveGraphSessionState';
import { checkNativeAudioFallbackNotice } from '../checkNativeAudioFallbackNotice';
import { initNativeAudioSettings } from '../initNativeAudioSettings';
import { notifyNativeAudioFallback } from '../notifyNativeAudioFallback';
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
    isNativeAudioHostUnavailable: vi.fn((_error: unknown) => false),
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
    retractEveryAttachment: vi.fn(),
    stopLivenessWatch: vi.fn(),
    stopPlayheadFeed: vi.fn(),
    disarmAutomation: vi.fn(),
    disarmMidi: vi.fn(),
    claimCarriedStrips: vi.fn(),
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

vi.mock('../../livePlayback/stopNativeEngineLivenessWatch', () => ({
    stopNativeEngineLivenessWatch: () => mocks.stopLivenessWatch(),
}));

vi.mock('../../livePlayback/stopNativeEnginePlayheadFeed', () => ({
    stopNativeEnginePlayheadFeed: () => mocks.stopPlayheadFeed(),
}));

vi.mock('../../livePlayback/disarmNativeLiveAutomationWriter', () => ({
    disarmNativeLiveAutomationWriter: () => mocks.disarmAutomation(),
}));

vi.mock('../../livePlayback/disarmNativeLiveMidiWriter', () => ({
    disarmNativeLiveMidiWriter: () => mocks.disarmMidi(),
}));

vi.mock('../../livePlayback/claimCarriedStrips', () => ({
    claimCarriedStrips: (ids: ReadonlySet<string>) => mocks.claimCarriedStrips(ids),
}));

function createDeferred<TValue>(): {
    promise: Promise<TValue>;
    resolve: (value: TValue) => void;
} {
    let resolvePromise: (value: TValue) => void = () => {};
    const promise = new Promise<TValue>((resolve) => {
        resolvePromise = resolve;
    });
    return { promise, resolve: resolvePromise };
}

engineAttachmentTracking.configure({
    markAttached: vi.fn(),
    readAttachedInstanceIds: () => new Set(),
    retractEveryAttachment: () => mocks.retractEveryAttachment(),
});

describe('nativeAudioDeviceSettings use cases', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        notifyNativeAudioFallback(null);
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
        nativeEngineRearmStore.set(defaultNativeEngineRearmState);
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.orphanedBackend = null;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.audibleCarrier = false;
        nativeLiveGraphSession.programmeCarrier = false;
        nativeLiveGraphSession.startsPending = 0;
        nativeLiveGraphSession.inputMonitorTrackIds = [];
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

    it('setNativeOutputDevice reads plugin states first, tears down live session, retracts attachments, and offers re-arm when rolling', async () => {
        const disposeBackend = vi.fn();
        nativeLiveGraphSession.backend = {
            dispose: disposeBackend,
        } as unknown as typeof nativeLiveGraphSession.backend;
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.rearmClaimed = true;
        nativeLiveGraphSession.audibleCarrier = true;
        nativeLiveGraphSession.programmeCarrier = true;
        nativeLiveGraphSession.inputMonitorTrackIds = ['track-1'];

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
        expect(disposeBackend).toHaveBeenCalledOnce();
        expect(nativeLiveGraphSession.backend).toBeNull();
        expect(nativeLiveGraphSession.rolling).toBe(false);
        expect(nativeLiveGraphSession.rearmClaimed).toBe(false);
        expect(nativeLiveGraphSession.audibleCarrier).toBe(false);
        expect(nativeLiveGraphSession.programmeCarrier).toBe(false);
        expect(nativeLiveGraphSession.inputMonitorTrackIds).toEqual([]);
        expect(mocks.stopLivenessWatch).toHaveBeenCalledOnce();
        expect(mocks.stopPlayheadFeed).toHaveBeenCalledOnce();
        expect(mocks.disarmAutomation).toHaveBeenCalledOnce();
        expect(mocks.disarmMidi).toHaveBeenCalledOnce();
        expect(mocks.claimCarriedStrips).toHaveBeenCalledWith(new Set());
        expect(mocks.retractEveryAttachment).toHaveBeenCalledOnce();
        expect(mocks.liveStatesCommit).toHaveBeenCalledWith(['p-1', 'p-2']);
        expect(mocks.forgetRetiredPluginInstances).toHaveBeenCalledWith(['p-1', 'p-2']);
        expect(nativeEngineRearmStore.value?.offers).toBe(1);
        expect(mocks.writeNativeAudioSettings).toHaveBeenCalledWith({
            ...defaultNativeAudioSettings,
            outputDevice: { id: 'out-2', name: 'Headphones' },
        });
    });

    it('tears down stopped session on applied reconfigure without offering re-arm', async () => {
        const disposeBackend = vi.fn();
        nativeLiveGraphSession.backend = {
            dispose: disposeBackend,
        } as unknown as typeof nativeLiveGraphSession.backend;
        nativeLiveGraphSession.rolling = false;

        mocks.setNativePreferredBufferFrames.mockResolvedValueOnce({
            outcome: 'applied',
            requestedBufferFrames: 512,
            retiredInstanceIds: [],
        });

        const result = await setNativeBufferFrames(512);

        expect(result).toEqual({ ok: true, outcome: 'applied' });
        expect(disposeBackend).toHaveBeenCalledOnce();
        expect(mocks.retractEveryAttachment).toHaveBeenCalledOnce();
        expect(nativeEngineRearmStore.value?.offers).toBe(0);
    });

    it('serializes back-to-back mutations and concurrent refreshes so no saved field is lost', async () => {
        const deferredOutput = createDeferred<{
            outcome: 'applied';
            retiredInstanceIds: string[];
            clockDriftWarning: null;
        }>();
        const deferredBuffer = createDeferred<{
            outcome: 'applied';
            requestedBufferFrames: number;
            retiredInstanceIds: string[];
        }>();
        let persisted = defaultNativeAudioSettings;
        mocks.readNativeAudioSettings.mockImplementation(() => persisted);
        mocks.writeNativeAudioSettings.mockImplementation((next: typeof defaultNativeAudioSettings) => {
            persisted = next;
        });
        mocks.setNativePreferredOutputDevice.mockReturnValueOnce(deferredOutput.promise);
        mocks.setNativePreferredBufferFrames.mockReturnValueOnce(deferredBuffer.promise);

        const p1 = setNativeOutputDevice({ id: 'out-2', name: 'Headphones' });
        const p2 = setNativeBufferFrames(256);
        const p3 = refreshNativeAudioDeviceState();

        // Buffer setter must wait for output setter in the FIFO queue.
        expect(mocks.setNativePreferredBufferFrames).not.toHaveBeenCalled();

        deferredOutput.resolve({ outcome: 'applied', retiredInstanceIds: [], clockDriftWarning: null });
        await p1;
        deferredBuffer.resolve({ outcome: 'applied', requestedBufferFrames: 256, retiredInstanceIds: [] });
        await Promise.all([p2, p3]);

        expect(persisted).toEqual({
            ...defaultNativeAudioSettings,
            outputDevice: { id: 'out-2', name: 'Headphones' },
            bufferFrames: 256,
        });
        expect(nativeAudioSettingsStore.value?.savedSettings).toEqual(persisted);
    });

    it('refuses changes while recording without persisting to localStorage or tearing down session', async () => {
        nativeLiveGraphSession.rolling = true;
        mocks.setNativePreferredBufferFrames.mockResolvedValueOnce({
            outcome: 'refused-while-recording',
            requestedBufferFrames: 128,
            retiredInstanceIds: [],
        });

        const result = await setNativeBufferFrames(128);

        expect(result).toEqual({ ok: false, outcome: 'refused-while-recording' });
        expect(mocks.writeNativeAudioSettings).not.toHaveBeenCalled();
        expect(mocks.retractEveryAttachment).not.toHaveBeenCalled();
        expect(nativeEngineRearmStore.value?.offers).toBe(0);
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

    it('initNativeAudioSettings applies saved settings on desktop and deduplicates identical fallback notices across lazy boot', async () => {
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
        const fallbackStatus = {
            running: true,
            requestedOutputDevice: saved.outputDevice,
            grantedOutputDeviceId: 'out-builtin',
            grantedOutputDeviceName: 'Built-in Speakers',
            outputFallbackNotice: {
                requestedDeviceId: 'out-usb',
                requestedDeviceName: 'USB DAC',
                grantedDeviceId: 'out-builtin',
                grantedDeviceName: 'Built-in Speakers',
                reason: 'device-missing' as const,
            },
            requestedInputDevice: saved.inputDevice,
            clockDriftWarning: null,
            requestedSampleRate: 48000,
            grantedSampleRate: 48000,
            supportedSampleRates: [48000],
        };
        mocks.getNativeAudioDeviceStatus.mockResolvedValue(fallbackStatus);

        await initNativeAudioSettings();
        await checkNativeAudioFallbackNotice();

        expect(mocks.setNativePreferredOutputDevice).toHaveBeenCalledWith(saved.outputDevice);
        expect(mocks.setNativePreferredInputDevice).toHaveBeenCalledWith(saved.inputDevice);
        expect(mocks.setNativePreferredBufferFrames).toHaveBeenCalledWith(256);
        expect(mocks.setNativePreferredSampleRate).toHaveBeenCalledWith(48000);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringMatching(/USB DAC.*Built-in Speakers/), 'warning');

        // Clearing notice resets dedup latch so a later fallback warns again.
        mocks.getNativeAudioDeviceStatus.mockResolvedValueOnce({ ...fallbackStatus, outputFallbackNotice: null });
        await checkNativeAudioFallbackNotice();
        mocks.getNativeAudioDeviceStatus.mockResolvedValueOnce(fallbackStatus);
        await checkNativeAudioFallbackNotice();
        expect(mocks.notifyUser).toHaveBeenCalledTimes(2);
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
