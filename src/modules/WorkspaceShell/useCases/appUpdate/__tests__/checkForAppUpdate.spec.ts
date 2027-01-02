import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { appUpdateStore, defaultAppUpdateState } from '../../../stores/appUpdateStore';
import { checkForAppUpdate } from '../checkForAppUpdate';

const runtimeState = vi.hoisted(() => ({
    isDesktop: true,
    transport: { isPlaying: false, isRecording: false },
    check: vi.fn<() => Promise<SourdawAppUpdateCheckResult>>(),
    openReleasePage: vi.fn<(url: string) => Promise<boolean>>(),
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: () => runtimeState.isDesktop,
    isSourdawRuntime: () => runtimeState.isDesktop,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    getTransportState: () => ({
        ...defaultTransportState,
        isPlaying: runtimeState.transport.isPlaying,
        isRecording: runtimeState.transport.isRecording,
    }),
}));

vi.mock('../../../repositories/appUpdateDesktop', () => ({
    appUpdateDesktop: () => {
        if (!runtimeState.isDesktop) {
            return undefined;
        }
        return {
            check: runtimeState.check,
            openReleasePage: runtimeState.openReleasePage,
        };
    },
}));

const sampleUpdate: SourdawAppUpdateCheckResult = {
    status: 'update-available',
    currentVersion: '0.1.0',
    latestVersion: '0.2.0',
    releaseUrl: 'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0',
    summaryLines: ['Improved audio export', 'Fixed MIDI timing'],
    projectFormatNotice: 'Project schema updated to v4.',
};

describe('checkForAppUpdate', () => {
    beforeEach(() => {
        runtimeState.isDesktop = true;
        runtimeState.transport = { isPlaying: false, isRecording: false };
        runtimeState.check.mockReset();
        runtimeState.openReleasePage.mockReset();
        vi.mocked(notifyUser).mockReset();
        appUpdateStore.set(defaultAppUpdateState);
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: true });
    });

    afterEach(() => {
        appUpdateStore.set(defaultAppUpdateState);
        preferencesStore.set(defaultPreferences);
    });

    it('returns unavailable without calling the bridge off-desktop', async () => {
        runtimeState.isDesktop = false;

        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({ status: 'unavailable' });
        expect(runtimeState.check).not.toHaveBeenCalled();
    });

    it.each([
        { label: 'playing', transport: { isPlaying: true, isRecording: false } },
        { label: 'recording', transport: { isPlaying: false, isRecording: true } },
    ])('does not check while transport is $label', async ({ transport }) => {
        runtimeState.transport = transport;

        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({ status: 'throttled' });
        expect(runtimeState.check).not.toHaveBeenCalled();
    });

    it('skips automatic checks when disabled in preferences, but allows manual checks', async () => {
        preferencesStore.set({ ...defaultPreferences, checkForUpdatesAutomatically: false });
        runtimeState.check.mockResolvedValue({ status: 'up-to-date', currentVersion: '0.1.0' });

        await expect(checkForAppUpdate({ manual: false })).resolves.toEqual({ status: 'throttled' });
        expect(runtimeState.check).not.toHaveBeenCalled();

        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        expect(runtimeState.check).toHaveBeenCalledWith({ manual: true });
    });

    it('stores an available update notice, preserving dismissal on automatic checks and clearing it on manual checks', async () => {
        runtimeState.check.mockResolvedValue(sampleUpdate);
        appUpdateStore.set({ checking: false, update: null, dismissedVersion: '0.2.0' });

        await expect(checkForAppUpdate({ manual: false })).resolves.toEqual(sampleUpdate);
        expect(appUpdateStore.value).toEqual({
            checking: false,
            update: {
                currentVersion: '0.1.0',
                latestVersion: '0.2.0',
                releaseUrl: 'https://github.com/jcosta33/sourdaw/releases/tag/v0.2.0',
                summaryLines: ['Improved audio export', 'Fixed MIDI timing'],
                projectFormatNotice: 'Project schema updated to v4.',
            },
            dismissedVersion: '0.2.0',
        });

        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual(sampleUpdate);
        expect(appUpdateStore.value?.dismissedVersion).toBeNull();
    });

    it('stays silent on automatic failures and up-to-date, and notifies gently on manual up-to-date or unavailable when idle', async () => {
        runtimeState.check.mockResolvedValueOnce({ status: 'unavailable' });
        await expect(checkForAppUpdate({ manual: false })).resolves.toEqual({ status: 'unavailable' });
        expect(notifyUser).not.toHaveBeenCalled();

        runtimeState.check.mockResolvedValueOnce({ status: 'up-to-date', currentVersion: '0.1.0' });
        await expect(checkForAppUpdate({ manual: false })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        expect(notifyUser).not.toHaveBeenCalled();

        runtimeState.check.mockResolvedValueOnce({ status: 'up-to-date', currentVersion: '0.1.0' });
        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({
            status: 'up-to-date',
            currentVersion: '0.1.0',
        });
        expect(notifyUser).toHaveBeenCalledWith('Sourdaw is up to date (v0.1.0).', 'info');

        runtimeState.check.mockResolvedValueOnce({ status: 'unavailable' });
        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({ status: 'unavailable' });
        expect(notifyUser).toHaveBeenCalledWith('Could not check for updates right now.', 'info');
    });

    it('suppresses manual completion notifications if playback starts while the check is in flight', async () => {
        let resolveCheck!: (value: SourdawAppUpdateCheckResult) => void;
        runtimeState.check.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveCheck = resolve;
                })
        );

        const pending = checkForAppUpdate({ manual: true });
        expect(appUpdateStore.value?.checking).toBe(true);

        runtimeState.transport = { isPlaying: true, isRecording: false };
        resolveCheck({ status: 'up-to-date', currentVersion: '0.1.0' });

        await expect(pending).resolves.toEqual({ status: 'up-to-date', currentVersion: '0.1.0' });
        expect(appUpdateStore.value?.checking).toBe(false);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('deduplicates overlapping calls while checking and handles rejected bridge calls cleanly', async () => {
        let resolveCheck!: (value: SourdawAppUpdateCheckResult) => void;
        runtimeState.check.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveCheck = resolve;
                })
        );

        const first = checkForAppUpdate({ manual: true });
        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({ status: 'throttled' });
        expect(runtimeState.check).toHaveBeenCalledTimes(1);

        resolveCheck({ status: 'up-to-date', currentVersion: '0.1.0' });
        await expect(first).resolves.toEqual({ status: 'up-to-date', currentVersion: '0.1.0' });
        expect(appUpdateStore.value?.checking).toBe(false);

        vi.mocked(notifyUser).mockReset();
        runtimeState.check.mockRejectedValueOnce(new Error('ipc failed'));
        await expect(checkForAppUpdate({ manual: false })).resolves.toEqual({ status: 'unavailable' });
        expect(appUpdateStore.value?.checking).toBe(false);
        expect(notifyUser).not.toHaveBeenCalled();

        runtimeState.check.mockRejectedValueOnce(new Error('ipc failed'));
        await expect(checkForAppUpdate({ manual: true })).resolves.toEqual({ status: 'unavailable' });
        expect(appUpdateStore.value?.checking).toBe(false);
        expect(notifyUser).toHaveBeenCalledWith('Could not check for updates right now.', 'info');
    });
});
