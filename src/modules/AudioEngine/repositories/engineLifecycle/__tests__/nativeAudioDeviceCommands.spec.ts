import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { getNativeAudioBufferStatus } from '../getNativeAudioBufferStatus';
import { getNativeAudioDeviceStatus } from '../getNativeAudioDeviceStatus';
import { listNativeAudioDevices } from '../listNativeAudioDevices';
import { setNativePreferredBufferFrames } from '../setNativePreferredBufferFrames';
import { setNativePreferredInputDevice } from '../setNativePreferredInputDevice';
import { setNativePreferredOutputDevice } from '../setNativePreferredOutputDevice';
import { setNativePreferredSampleRate } from '../setNativePreferredSampleRate';

vi.mock('#/utils/desktopBridge', () => ({
    isDesktopRuntime: vi.fn(),
    desktopInvoke: vi.fn(),
    isNativeHostUnavailableError: vi.fn(() => false),
}));

describe('native audio device engineLifecycle commands', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
    });

    it('listNativeAudioDevices validates outputs and inputs from list_audio_devices', async () => {
        const payload = {
            outputs: [
                {
                    id: 'out-1',
                    name: 'Studio Monitors',
                    isDefault: true,
                    supportedMinBufferFrames: 64,
                    supportedMaxBufferFrames: 2048,
                    supportedStepBufferFrames: 64,
                    supportedSampleRates: [44100, 48000, 96000],
                },
            ],
            inputs: [
                {
                    id: 'in-1',
                    name: 'USB Mic',
                    isDefault: false,
                    supportedMinBufferFrames: null,
                    supportedMaxBufferFrames: null,
                    supportedStepBufferFrames: null,
                    supportedSampleRates: [48000],
                },
            ],
        };
        vi.mocked(desktopInvoke).mockResolvedValue(payload);

        await expect(listNativeAudioDevices()).resolves.toEqual(payload);
        expect(desktopInvoke).toHaveBeenCalledWith('list_audio_devices');
    });

    it('getNativeAudioDeviceStatus validates fallback notices and clock drift warnings', async () => {
        const payload = {
            running: true,
            requestedOutputDevice: { id: 'out-missing', name: 'Headset' },
            grantedOutputDeviceId: 'out-default',
            grantedOutputDeviceName: 'Built-in Output',
            outputFallbackNotice: {
                requestedDeviceId: 'out-missing',
                requestedDeviceName: 'Headset',
                grantedDeviceId: 'out-default',
                grantedDeviceName: 'Built-in Output',
                reason: 'device-missing',
            },
            requestedInputDevice: { id: 'in-usb', name: 'USB Mic' },
            clockDriftWarning: {
                outputDeviceId: 'out-default',
                outputDeviceName: 'Built-in Output',
                inputDeviceId: 'in-usb',
                inputDeviceName: 'USB Mic',
                aggregateDeviceHint: 'Create an Aggregate Device in Audio MIDI Setup.',
            },
            requestedSampleRate: 96000,
            grantedSampleRate: 48000,
            supportedSampleRates: [44100, 48000],
        };
        vi.mocked(desktopInvoke).mockResolvedValue(payload);

        await expect(getNativeAudioDeviceStatus()).resolves.toEqual(payload);
        expect(desktopInvoke).toHaveBeenCalledWith('get_audio_device_status');
    });

    it('getNativeAudioBufferStatus validates buffer status fields', async () => {
        const payload = {
            running: true,
            requestedBufferFrames: 128,
            grantedBufferFrames: 256,
            supportedMinBufferFrames: 64,
            supportedMaxBufferFrames: 2048,
            supportedStepBufferFrames: 1,
            sampleRate: 48000,
        };
        vi.mocked(desktopInvoke).mockResolvedValue(payload);

        await expect(getNativeAudioBufferStatus()).resolves.toEqual(payload);
        expect(desktopInvoke).toHaveBeenCalledWith('get_audio_buffer_status');
    });

    it('invokes buffer, output, input, and sample rate setters with exact wire args', async () => {
        vi.mocked(desktopInvoke)
            .mockResolvedValueOnce({
                outcome: 'applied',
                requestedBufferFrames: 256,
                retiredInstanceIds: ['inst-1'],
            })
            .mockResolvedValueOnce({
                outcome: 'applied',
                retiredInstanceIds: [],
                clockDriftWarning: null,
            })
            .mockResolvedValueOnce({
                outcome: 'refused-while-recording',
                retiredInstanceIds: [],
                clockDriftWarning: null,
            })
            .mockResolvedValueOnce({
                outcome: 'invalid-sample-rate',
                requestedSampleRate: 0,
                retiredInstanceIds: [],
            });

        await expect(setNativePreferredBufferFrames(256)).resolves.toEqual({
            outcome: 'applied',
            requestedBufferFrames: 256,
            retiredInstanceIds: ['inst-1'],
        });
        expect(desktopInvoke).toHaveBeenNthCalledWith(1, 'set_preferred_buffer_frames', {
            requestedBufferFrames: 256,
        });

        await expect(setNativePreferredOutputDevice({ id: 'out-1', name: 'Monitors' })).resolves.toEqual({
            outcome: 'applied',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });
        expect(desktopInvoke).toHaveBeenNthCalledWith(2, 'set_preferred_output_device', {
            device: { id: 'out-1', name: 'Monitors' },
        });

        await expect(setNativePreferredInputDevice(null)).resolves.toEqual({
            outcome: 'refused-while-recording',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });
        expect(desktopInvoke).toHaveBeenNthCalledWith(3, 'set_preferred_input_device', {
            device: null,
        });

        await expect(setNativePreferredSampleRate(0)).resolves.toEqual({
            outcome: 'invalid-sample-rate',
            requestedSampleRate: 0,
            retiredInstanceIds: [],
        });
        expect(desktopInvoke).toHaveBeenNthCalledWith(4, 'set_preferred_sample_rate', {
            requestedSampleRate: 0,
        });
    });

    it('rejects malformed payloads rather than guessing', async () => {
        vi.mocked(desktopInvoke).mockResolvedValueOnce({ outputs: [], inputs: 'bad' });
        await expect(listNativeAudioDevices()).rejects.toThrow('list_audio_devices.inputs');

        vi.mocked(desktopInvoke).mockResolvedValueOnce({ outcome: 'unknown', retiredInstanceIds: [] });
        await expect(setNativePreferredBufferFrames(256)).rejects.toThrow('unrecognized set_preferred_buffer_frames');

        vi.mocked(desktopInvoke).mockResolvedValueOnce({ running: 'yes' });
        await expect(getNativeAudioDeviceStatus()).rejects.toThrow('get_audio_device_status.running');
    });

    it('short-circuits off-desktop without calling desktopInvoke', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        await expect(listNativeAudioDevices()).resolves.toEqual({ outputs: [], inputs: [] });
        await expect(getNativeAudioDeviceStatus()).resolves.toBeNull();
        await expect(getNativeAudioBufferStatus()).resolves.toBeNull();
        await expect(setNativePreferredBufferFrames(256)).resolves.toEqual({
            outcome: 'unchanged',
            requestedBufferFrames: 256,
            retiredInstanceIds: [],
        });
        await expect(setNativePreferredOutputDevice(null)).resolves.toEqual({
            outcome: 'unchanged',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });
        await expect(setNativePreferredInputDevice(null)).resolves.toEqual({
            outcome: 'unchanged',
            retiredInstanceIds: [],
            clockDriftWarning: null,
        });
        await expect(setNativePreferredSampleRate(48000)).resolves.toEqual({
            outcome: 'unchanged',
            requestedSampleRate: 48000,
            retiredInstanceIds: [],
        });
        expect(desktopInvoke).not.toHaveBeenCalled();
    });
});
