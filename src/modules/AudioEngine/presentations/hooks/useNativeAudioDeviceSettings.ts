import { useEffect } from 'react';

import { useStore } from '#/infra/store/useStore';

import {
    defaultNativeAudioSettingsState,
    type NativeAudioDeviceDescriptor,
    type NativeAudioSettingsState,
    type NativeRequestedAudioDevice,
} from '../../models/NativeAudioDeviceSettings';
import { nativeAudioSettingsStore } from '../../stores/nativeAudioSettingsStore';
import { refreshNativeAudioDeviceState } from '../../useCases/audioDeviceSelection/refreshNativeAudioDeviceState';
import { setNativeBufferFrames } from '../../useCases/audioDeviceSelection/setNativeBufferFrames';
import { setNativeInputDevice } from '../../useCases/audioDeviceSelection/setNativeInputDevice';
import { setNativeOutputDevice } from '../../useCases/audioDeviceSelection/setNativeOutputDevice';
import { setNativeSampleRate } from '../../useCases/audioDeviceSelection/setNativeSampleRate';

export type UseNativeAudioDeviceSettingsResult = {
    readonly state: NativeAudioSettingsState;
    readonly refresh: () => void;
    readonly selectOutputDevice: (deviceId: string) => void;
    readonly selectInputDevice: (deviceId: string) => void;
    readonly selectBufferFrames: (rawFrames: string) => void;
    readonly selectSampleRate: (rawSampleRate: string) => void;
};

function resolveRequestedDevice(
    deviceId: string,
    descriptors: readonly NativeAudioDeviceDescriptor[],
    savedDevice: NativeRequestedAudioDevice | null,
    statusDevice: NativeRequestedAudioDevice | null
): NativeRequestedAudioDevice | null {
    if (deviceId === '') {
        return null;
    }
    const listed = descriptors.find((descriptor) => descriptor.id === deviceId);
    if (listed) {
        return { id: listed.id, name: listed.name };
    }
    if (statusDevice?.id === deviceId) {
        return statusDevice;
    }
    if (savedDevice?.id === deviceId) {
        return savedDevice;
    }
    return { id: deviceId, name: null };
}

function parseOptionalPositiveInt(raw: string): number | null {
    if (raw === '') {
        return null;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }
    return parsed;
}

/** Subscribe to native audio device state and expose reconfiguration handlers for the desktop picker. */
export function useNativeAudioDeviceSettings(): UseNativeAudioDeviceSettingsResult {
    const state = useStore(nativeAudioSettingsStore, defaultNativeAudioSettingsState);

    useEffect(() => {
        void refreshNativeAudioDeviceState();
    }, []);

    const refresh = (): void => {
        void refreshNativeAudioDeviceState();
    };

    const selectOutputDevice = (deviceId: string): void => {
        const target = resolveRequestedDevice(
            deviceId,
            state.inventory.outputs,
            state.savedSettings.outputDevice,
            state.deviceStatus?.requestedOutputDevice ?? null
        );
        void setNativeOutputDevice(target);
    };

    const selectInputDevice = (deviceId: string): void => {
        const target = resolveRequestedDevice(
            deviceId,
            state.inventory.inputs,
            state.savedSettings.inputDevice,
            state.deviceStatus?.requestedInputDevice ?? null
        );
        void setNativeInputDevice(target);
    };

    const selectBufferFrames = (rawFrames: string): void => {
        if (rawFrames === '') {
            void setNativeBufferFrames(null);
            return;
        }
        const parsed = parseOptionalPositiveInt(rawFrames);
        if (parsed !== null) {
            void setNativeBufferFrames(parsed);
        }
    };

    const selectSampleRate = (rawSampleRate: string): void => {
        if (rawSampleRate === '') {
            void setNativeSampleRate(null);
            return;
        }
        const parsed = parseOptionalPositiveInt(rawSampleRate);
        if (parsed !== null) {
            void setNativeSampleRate(parsed);
        }
    };

    return {
        state,
        refresh,
        selectOutputDevice,
        selectInputDevice,
        selectBufferFrames,
        selectSampleRate,
    };
}
