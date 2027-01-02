import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    defaultNativeAudioSettings,
    defaultNativeAudioSettingsState,
    type NativeAudioSettingsState,
} from '../../../models/NativeAudioDeviceSettings';
import { audioDeviceStore } from '../../../stores/audioDeviceStore';
import { nativeAudioSettingsStore } from '../../../stores/nativeAudioSettingsStore';
import { AudioDevicePicker } from '../AudioDevicePicker';

const mocks = vi.hoisted(() => ({
    isDesktopRuntime: vi.fn(() => false),
    getAudioDevices: vi.fn(() =>
        Promise.resolve([
            { id: 'out1', kind: 'audiooutput', label: 'Headphones' },
            { id: 'out2', kind: 'audiooutput', label: 'Speakers' },
            { id: 'in1', kind: 'audioinput', label: 'Microphone' },
            { id: 'in2', kind: 'audioinput', label: 'Line In' },
        ])
    ),
    setOutputDevice: vi.fn(),
    setInputDevice: vi.fn(),
    refreshNativeAudioDeviceState: vi.fn(() => Promise.resolve()),
    setNativeOutputDevice: vi.fn(() => Promise.resolve({ ok: true, outcome: 'applied' })),
    setNativeInputDevice: vi.fn(() => Promise.resolve({ ok: true, outcome: 'applied' })),
    setNativeBufferFrames: vi.fn(() => Promise.resolve({ ok: true, outcome: 'applied' })),
    setNativeSampleRate: vi.fn(() => Promise.resolve({ ok: true, outcome: 'applied' })),
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: () => mocks.isDesktopRuntime(),
}));

vi.mock('../../../useCases/audioDeviceSelection/setInputDevice', () => ({
    setInputDevice: (id: string) => mocks.setInputDevice(id),
}));

vi.mock('../../../useCases/audioDeviceSelection/setOutputDevice', () => ({
    setOutputDevice: (id: string) => mocks.setOutputDevice(id),
}));

vi.mock('../../../useCases/audioDeviceSelection/getAudioDevices', () => ({
    getAudioDevices: () => mocks.getAudioDevices(),
}));

vi.mock('../../../useCases/audioDeviceSelection/refreshNativeAudioDeviceState', () => ({
    refreshNativeAudioDeviceState: () => mocks.refreshNativeAudioDeviceState(),
}));

vi.mock('../../../useCases/audioDeviceSelection/setNativeOutputDevice', () => ({
    setNativeOutputDevice: (device: unknown) => mocks.setNativeOutputDevice(device),
}));

vi.mock('../../../useCases/audioDeviceSelection/setNativeInputDevice', () => ({
    setNativeInputDevice: (device: unknown) => mocks.setNativeInputDevice(device),
}));

vi.mock('../../../useCases/audioDeviceSelection/setNativeBufferFrames', () => ({
    setNativeBufferFrames: (frames: unknown) => mocks.setNativeBufferFrames(frames),
}));

vi.mock('../../../useCases/audioDeviceSelection/setNativeSampleRate', () => ({
    setNativeSampleRate: (rate: unknown) => mocks.setNativeSampleRate(rate),
}));

const WEB_OUTPUT_FACT =
    'On the web, output selection uses browser AudioContext.setSinkId where supported. Buffer size and sample rate are controlled by the browser.';

function buildDesktopState(overrides: Partial<NativeAudioSettingsState> = {}): NativeAudioSettingsState {
    return {
        ...defaultNativeAudioSettingsState,
        inventory: {
            outputs: [
                {
                    id: 'out-1',
                    name: 'Studio Monitors',
                    isDefault: true,
                    supportedMinBufferFrames: 64,
                    supportedMaxBufferFrames: 1024,
                    supportedStepBufferFrames: 1,
                    supportedSampleRates: [44100, 48000, 96000],
                },
                {
                    id: 'out-2',
                    name: 'Headphones',
                    isDefault: false,
                    supportedMinBufferFrames: 128,
                    supportedMaxBufferFrames: 512,
                    supportedStepBufferFrames: 128,
                    supportedSampleRates: [48000],
                },
            ],
            inputs: [
                {
                    id: 'in-1',
                    name: 'USB Mic',
                    isDefault: true,
                    supportedMinBufferFrames: null,
                    supportedMaxBufferFrames: null,
                    supportedStepBufferFrames: null,
                    supportedSampleRates: [48000],
                },
            ],
        },
        deviceStatus: {
            running: true,
            requestedOutputDevice: { id: 'out-1', name: 'Studio Monitors' },
            grantedOutputDeviceId: 'out-1',
            grantedOutputDeviceName: 'Studio Monitors',
            outputFallbackNotice: null,
            requestedInputDevice: { id: 'in-1', name: 'USB Mic' },
            clockDriftWarning: null,
            requestedSampleRate: 48000,
            grantedSampleRate: 48000,
            supportedSampleRates: [44100, 48000, 96000],
        },
        bufferStatus: {
            running: true,
            requestedBufferFrames: 256,
            grantedBufferFrames: 256,
            supportedMinBufferFrames: 64,
            supportedMaxBufferFrames: 1024,
            supportedStepBufferFrames: 1,
            sampleRate: 48000,
        },
        savedSettings: {
            ...defaultNativeAudioSettings,
            outputDevice: { id: 'out-1', name: 'Studio Monitors' },
            inputDevice: { id: 'in-1', name: 'USB Mic' },
            bufferFrames: 256,
            sampleRate: 48000,
        },
        ...overrides,
    };
}

describe('AudioDevicePicker', () => {
    const originalSetSinkId = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'setSinkId');

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.isDesktopRuntime.mockReturnValue(false);
        audioDeviceStore.set({ selectedInputId: null, selectedOutputId: null });
        nativeAudioSettingsStore.set(defaultNativeAudioSettingsState);
        Object.defineProperty(AudioContext.prototype, 'setSinkId', {
            value: vi.fn(),
            configurable: true,
            writable: true,
        });
    });

    afterEach(() => {
        if (originalSetSinkId) {
            Object.defineProperty(AudioContext.prototype, 'setSinkId', originalSetSinkId);
        } else {
            Reflect.deleteProperty(AudioContext.prototype, 'setSinkId');
        }
    });

    describe('web mode', () => {
        it('updates both selections when the shared device store changes', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => expect(screen.getByText('Headphones')).toBeInTheDocument());
            expect(screen.getByLabelText('Audio input device')).toHaveValue('');
            expect(screen.getByLabelText('Audio output device')).toHaveValue('');
            act(() => audioDeviceStore.set({ selectedInputId: 'in1', selectedOutputId: 'out1' }));
            expect(screen.getByLabelText('Audio input device')).toHaveValue('in1');
            expect(screen.getByLabelText('Audio output device')).toHaveValue('out1');
        });

        it('should render without crashing', async () => {
            const { container } = render(<AudioDevicePicker />);
            await waitFor(() => {
                expect(container.firstChild).toBeTruthy();
            });
        });

        it('should fetch devices on mount', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => {
                expect(mocks.getAudioDevices).toHaveBeenCalled();
            });
        });

        it('should render Output and Input sections', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => {
                expect(screen.getByText('Output')).toBeInTheDocument();
                expect(screen.getByText('Input')).toBeInTheDocument();
            });
        });

        it('should render output and input devices', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => {
                expect(screen.getByText('Headphones')).toBeInTheDocument();
                expect(screen.getByText('Speakers')).toBeInTheDocument();
                expect(screen.getByText('Microphone')).toBeInTheDocument();
                expect(screen.getByText('Line In')).toBeInTheDocument();
            });
        });

        it('should call setOutputDevice when output selection changes', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => expect(screen.getByText('Headphones')).toBeInTheDocument());
            fireEvent.change(screen.getByLabelText('Audio output device'), { target: { value: 'out1' } });
            expect(mocks.setOutputDevice).toHaveBeenCalledWith('out1');
        });

        it('should call setInputDevice when input selection changes', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => expect(screen.getByText('Microphone')).toBeInTheDocument());
            fireEvent.change(screen.getByLabelText('Audio input device'), { target: { value: 'in1' } });
            expect(mocks.setInputDevice).toHaveBeenCalledWith('in1');
        });

        it('should refresh devices when refresh button is clicked', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => expect(screen.getByText('Headphones')).toBeInTheDocument());
            fireEvent.click(screen.getByLabelText('Refresh audio devices'));
            expect(mocks.getAudioDevices).toHaveBeenCalledTimes(2);
        });

        it('should show Default option', async () => {
            render(<AudioDevicePicker />);
            await waitFor(() => {
                const selects = screen.getAllByText('Default');
                expect(selects.length).toBeGreaterThanOrEqual(1);
            });
        });

        it('says inside both disabled fields that it is detecting devices', async () => {
            render(<AudioDevicePicker />);

            for (const name of ['Audio output device', 'Audio input device']) {
                const select = screen.getByRole('combobox', { name });
                expect(select).toBeDisabled();
                expect(select).toHaveTextContent('Detecting devices...');
            }

            await waitFor(() => expect(screen.queryByText('Detecting devices...')).not.toBeInTheDocument());
        });

        it('describes web output selection and browser-managed buffer/sample rate honestly', async () => {
            render(<AudioDevicePicker />);

            expect(screen.getByRole('combobox', { name: 'Audio output device' })).toHaveAccessibleDescription(
                WEB_OUTPUT_FACT
            );
            await waitFor(() => expect(screen.getByText('Headphones')).toBeInTheDocument());
        });

        it('disables output selection and explains when AudioContext.setSinkId is unsupported', async () => {
            Reflect.deleteProperty(AudioContext.prototype, 'setSinkId');

            render(<AudioDevicePicker />);
            await waitFor(() => expect(screen.getByText('Microphone')).toBeInTheDocument());

            expect(screen.getByRole('combobox', { name: 'Audio output device' })).toBeDisabled();
            expect(screen.getByRole('combobox', { name: 'Audio input device' })).not.toBeDisabled();
            expect(
                screen.getByText(/does not support output device selection \(AudioContext\.setSinkId\)/)
            ).toBeInTheDocument();
        });
    });

    describe('desktop mode', () => {
        beforeEach(() => {
            mocks.isDesktopRuntime.mockReturnValue(true);
        });

        it('renders device-reported output, input, buffer size with ms delay, and sample rate options', () => {
            nativeAudioSettingsStore.set(buildDesktopState());
            render(<AudioDevicePicker />);

            expect(mocks.refreshNativeAudioDeviceState).toHaveBeenCalledOnce();
            expect(screen.getByRole('option', { name: 'Studio Monitors (Default)' })).toBeInTheDocument();
            expect(screen.getByRole('option', { name: 'USB Mic (Default)' })).toBeInTheDocument();
            expect(screen.getByRole('option', { name: '256 samples (5.3 ms)' })).toBeInTheDocument();
            expect(screen.getByRole('option', { name: '44.1 kHz' })).toBeInTheDocument();
            expect(screen.getByRole('option', { name: '48 kHz' })).toBeInTheDocument();
            expect(screen.getByRole('option', { name: '96 kHz' })).toBeInTheDocument();
        });

        it('displays requested vs granted buffer size and sample rate when hardware grants a different value', () => {
            nativeAudioSettingsStore.set(
                buildDesktopState({
                    deviceStatus: {
                        running: true,
                        requestedOutputDevice: { id: 'out-1', name: 'Studio Monitors' },
                        grantedOutputDeviceId: 'out-1',
                        grantedOutputDeviceName: 'Studio Monitors',
                        outputFallbackNotice: null,
                        requestedInputDevice: null,
                        clockDriftWarning: null,
                        requestedSampleRate: 96000,
                        grantedSampleRate: 48000,
                        supportedSampleRates: [44100, 48000, 96000],
                    },
                    bufferStatus: {
                        running: true,
                        requestedBufferFrames: 128,
                        grantedBufferFrames: 256,
                        supportedMinBufferFrames: 64,
                        supportedMaxBufferFrames: 1024,
                        supportedStepBufferFrames: 1,
                        sampleRate: 48000,
                    },
                })
            );

            render(<AudioDevicePicker />);

            expect(
                screen.getByText('Requested 128 samples (2.7 ms) · Granted 256 samples (5.3 ms)')
            ).toBeInTheDocument();
            expect(screen.getByText('Requested 96 kHz · Granted 48 kHz')).toBeInTheDocument();
        });

        it('shows fallback warning, clock drift warning with Aggregate Device hint, and recording refusal alert', () => {
            nativeAudioSettingsStore.set(
                buildDesktopState({
                    deviceStatus: {
                        running: true,
                        requestedOutputDevice: { id: 'out-missing', name: 'Bluetooth Headset' },
                        grantedOutputDeviceId: 'out-1',
                        grantedOutputDeviceName: 'Studio Monitors',
                        outputFallbackNotice: {
                            requestedDeviceId: 'out-missing',
                            requestedDeviceName: 'Bluetooth Headset',
                            grantedDeviceId: 'out-1',
                            grantedDeviceName: 'Studio Monitors',
                            reason: 'device-missing',
                        },
                        requestedInputDevice: { id: 'in-1', name: 'USB Mic' },
                        clockDriftWarning: {
                            outputDeviceId: 'out-1',
                            outputDeviceName: 'Studio Monitors',
                            inputDeviceId: 'in-1',
                            inputDeviceName: 'USB Mic',
                            aggregateDeviceHint: 'Create an Aggregate Device in Audio MIDI Setup to sync clocks.',
                        },
                        requestedSampleRate: 48000,
                        grantedSampleRate: 48000,
                        supportedSampleRates: [48000],
                    },
                    lastError: 'Cannot change audio settings while recording is active. Stop recording first.',
                })
            );

            render(<AudioDevicePicker />);

            const statuses = screen.getAllByRole('status');
            expect(statuses[0]).toHaveTextContent(
                /Requested output “Bluetooth Headset” was disconnected or missing\. Audio is playing on Studio Monitors\./
            );
            expect(statuses[1]).toHaveTextContent(/clock drift/);
            expect(statuses[1]).toHaveTextContent(/Aggregate Device in Audio MIDI Setup/);
            expect(screen.getByRole('alert')).toHaveTextContent(
                'Cannot change audio settings while recording is active. Stop recording first.'
            );
        });

        it('binds output select to the granted fallback device so reconnecting the missing device allows switching straight back', () => {
            nativeAudioSettingsStore.set(
                buildDesktopState({
                    inventory: {
                        outputs: [
                            {
                                id: 'out-1',
                                name: 'Studio Monitors',
                                isDefault: true,
                                supportedMinBufferFrames: 64,
                                supportedMaxBufferFrames: 1024,
                                supportedStepBufferFrames: 1,
                                supportedSampleRates: [48000],
                            },
                            {
                                id: 'out-missing',
                                name: 'Bluetooth Headset',
                                isDefault: false,
                                supportedMinBufferFrames: 64,
                                supportedMaxBufferFrames: 1024,
                                supportedStepBufferFrames: 1,
                                supportedSampleRates: [48000],
                            },
                        ],
                        inputs: [],
                    },
                    deviceStatus: {
                        running: true,
                        requestedOutputDevice: { id: 'out-missing', name: 'Bluetooth Headset' },
                        grantedOutputDeviceId: 'out-1',
                        grantedOutputDeviceName: 'Studio Monitors',
                        outputFallbackNotice: {
                            requestedDeviceId: 'out-missing',
                            requestedDeviceName: 'Bluetooth Headset',
                            grantedDeviceId: 'out-1',
                            grantedDeviceName: 'Studio Monitors',
                            reason: 'device-missing',
                        },
                        requestedInputDevice: null,
                        clockDriftWarning: null,
                        requestedSampleRate: 48000,
                        grantedSampleRate: 48000,
                        supportedSampleRates: [48000],
                    },
                })
            );

            render(<AudioDevicePicker />);

            const outputSelect = screen.getByLabelText('Audio output device');
            expect(outputSelect).toHaveValue('out-1');

            fireEvent.change(outputSelect, { target: { value: 'out-missing' } });
            expect(mocks.setNativeOutputDevice).toHaveBeenCalledWith({
                id: 'out-missing',
                name: 'Bluetooth Headset',
            });
        });

        it('dispatches native reconfiguration use cases on selection changes and refresh', () => {
            nativeAudioSettingsStore.set(buildDesktopState());
            render(<AudioDevicePicker />);

            fireEvent.change(screen.getByLabelText('Audio output device'), { target: { value: 'out-2' } });
            expect(mocks.setNativeOutputDevice).toHaveBeenCalledWith({ id: 'out-2', name: 'Headphones' });

            fireEvent.change(screen.getByLabelText('Audio input device'), { target: { value: '' } });
            expect(mocks.setNativeInputDevice).toHaveBeenCalledWith(null);

            fireEvent.change(screen.getByLabelText('Buffer size'), { target: { value: '512' } });
            expect(mocks.setNativeBufferFrames).toHaveBeenCalledWith(512);

            fireEvent.change(screen.getByLabelText('Sample rate'), { target: { value: '96000' } });
            expect(mocks.setNativeSampleRate).toHaveBeenCalledWith(96000);

            fireEvent.click(screen.getByLabelText('Refresh audio devices'));
            expect(mocks.refreshNativeAudioDeviceState).toHaveBeenCalledTimes(2);
        });

        it('disables buffer size and sample rate when the device reports no supported values', () => {
            nativeAudioSettingsStore.set(
                buildDesktopState({
                    inventory: {
                        outputs: [
                            {
                                id: 'out-opaque',
                                name: 'Opaque Device',
                                isDefault: true,
                                supportedMinBufferFrames: null,
                                supportedMaxBufferFrames: null,
                                supportedStepBufferFrames: null,
                                supportedSampleRates: [],
                            },
                        ],
                        inputs: [],
                    },
                    deviceStatus: {
                        running: false,
                        requestedOutputDevice: null,
                        grantedOutputDeviceId: null,
                        grantedOutputDeviceName: null,
                        outputFallbackNotice: null,
                        requestedInputDevice: null,
                        clockDriftWarning: null,
                        requestedSampleRate: null,
                        grantedSampleRate: null,
                        supportedSampleRates: [],
                    },
                    bufferStatus: null,
                    savedSettings: defaultNativeAudioSettings,
                })
            );

            render(<AudioDevicePicker />);

            expect(screen.getByRole('combobox', { name: 'Buffer size' })).toBeDisabled();
            expect(screen.getByRole('combobox', { name: 'Sample rate' })).toBeDisabled();
            expect(
                screen.getByText('This audio device does not report selectable buffer sizes.')
            ).toBeInTheDocument();
            expect(
                screen.getByText('This audio device does not report selectable sample rates.')
            ).toBeInTheDocument();
        });
    });
});
