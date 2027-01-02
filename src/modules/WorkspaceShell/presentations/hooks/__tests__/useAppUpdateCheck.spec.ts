import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { useAppUpdateCheck } from '../useAppUpdateCheck';

const mocks = vi.hoisted(() => ({
    checkForAppUpdate: vi.fn(async () => ({ status: 'up-to-date', currentVersion: '0.1.0' })),
    isDesktop: true,
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: () => mocks.isDesktop,
    isSourdawRuntime: () => mocks.isDesktop,
}));

vi.mock('../../../useCases/appUpdate/checkForAppUpdate', () => ({
    checkForAppUpdate: mocks.checkForAppUpdate,
}));

describe('useAppUpdateCheck', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.isDesktop = true;
        mocks.checkForAppUpdate.mockClear();
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: false });
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
    });

    afterEach(() => {
        vi.useRealTimers();
        preferencesStore.set(defaultPreferences);
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
    });

    it('does not schedule checks off-desktop or when automatic checks are disabled', () => {
        mocks.isDesktop = false;
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: true });

        const offDesktop = renderHook(() => useAppUpdateCheck());
        act(() => {
            vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 10_000);
        });
        expect(mocks.checkForAppUpdate).not.toHaveBeenCalled();
        offDesktop.unmount();

        mocks.isDesktop = true;
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: false });

        const disabled = renderHook(() => useAppUpdateCheck());
        act(() => {
            vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 10_000);
        });
        expect(mocks.checkForAppUpdate).not.toHaveBeenCalled();
        disabled.unmount();
    });

    it('does not schedule checks while playing, recording, or starting a recording', () => {
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: true });
        transportStore.set({ ...defaultTransportState, isPlaying: true });

        const playing = renderHook(() => useAppUpdateCheck());
        act(() => {
            vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 10_000);
        });
        expect(mocks.checkForAppUpdate).not.toHaveBeenCalled();
        playing.unmount();

        transportStore.set({ ...defaultTransportState, isRecording: true });

        const recording = renderHook(() => useAppUpdateCheck());
        act(() => {
            vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 10_000);
        });
        expect(mocks.checkForAppUpdate).not.toHaveBeenCalled();
        recording.unmount();

        transportStore.set(defaultTransportState);
        recordingStartStore.set(true);

        const countIn = renderHook(() => useAppUpdateCheck());
        act(() => {
            vi.advanceTimersByTime(10_000);
        });
        expect(mocks.checkForAppUpdate).not.toHaveBeenCalled();
        countIn.unmount();
    });

    it('runs an idle check after 5s and repeats after 24h when enabled, clearing timers on unmount or playback start', () => {
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: true });
        const { unmount } = renderHook(() => useAppUpdateCheck());

        act(() => {
            vi.advanceTimersByTime(4_999);
        });
        expect(mocks.checkForAppUpdate).not.toHaveBeenCalled();

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(mocks.checkForAppUpdate).toHaveBeenCalledTimes(1);
        expect(mocks.checkForAppUpdate).toHaveBeenLastCalledWith({ manual: false });

        act(() => {
            vi.advanceTimersByTime(24 * 60 * 60 * 1000);
        });
        expect(mocks.checkForAppUpdate).toHaveBeenCalledTimes(2);

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: true });
        });
        act(() => {
            vi.advanceTimersByTime(24 * 60 * 60 * 1000);
        });
        expect(mocks.checkForAppUpdate).toHaveBeenCalledTimes(2);

        act(() => {
            transportStore.set({ ...defaultTransportState, isPlaying: false });
        });
        unmount();
        act(() => {
            vi.advanceTimersByTime(10_000);
        });
        expect(mocks.checkForAppUpdate).toHaveBeenCalledTimes(2);
    });
});
