import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { readLoopStationNativeLoopBusy } from '#/modules/SessionLauncher/stores';
import { recordingStartStore } from '#/modules/Transport/stores';
import { getTransportState } from '#/modules/Transport/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { appUpdateDesktop } from '../../repositories/appUpdateDesktop';
import { appUpdateStore, defaultAppUpdateState } from '../../stores/appUpdateStore';

type CheckForAppUpdateInput = {
    readonly manual?: boolean;
};

type UpdateAvailableResult = Extract<SourdawAppUpdateCheckResult, { readonly status: 'update-available' }>;

function isTransportBusy(): boolean {
    const transport = getTransportState();
    return (
        Boolean(transport?.isPlaying || transport?.isRecording) ||
        recordingStartStore.value === true ||
        readLoopStationNativeLoopBusy()
    );
}

function buildUpdateNotice(result: UpdateAvailableResult): SourdawAppUpdateNotice {
    const notice: {
        currentVersion: string;
        latestVersion: string;
        releaseUrl: string;
        summaryLines: readonly string[];
        projectFormatNotice?: string;
        publishedAt?: string;
    } = {
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        releaseUrl: result.releaseUrl,
        summaryLines: result.summaryLines,
    };
    if (result.projectFormatNotice !== undefined) {
        notice.projectFormatNotice = result.projectFormatNotice;
    }
    if (result.publishedAt !== undefined) {
        notice.publishedAt = result.publishedAt;
    }
    return notice;
}

function notifyManualUnavailable(manual: boolean): void {
    if (manual && !isTransportBusy()) {
        notifyUser('Could not check for updates right now.', 'info');
    }
}

function applyUpdateCheckResult(result: SourdawAppUpdateCheckResult, manual: boolean): void {
    const latestState = appUpdateStore.value ?? defaultAppUpdateState;

    if (result.status === 'update-available') {
        appUpdateStore.set({
            checking: false,
            update: buildUpdateNotice(result),
            dismissedVersion: manual ? null : latestState.dismissedVersion,
        });
        return;
    }

    if (result.status === 'up-to-date') {
        appUpdateStore.set({
            ...latestState,
            checking: false,
            update: null,
        });
        if (manual && !isTransportBusy()) {
            notifyUser(`Sourdaw is up to date (v${result.currentVersion}).`, 'info');
        }
        return;
    }

    appUpdateStore.set({
        ...latestState,
        checking: false,
    });
    if (result.status === 'unavailable') {
        notifyManualUnavailable(manual);
    }
}

function shouldThrottleAppUpdateCheck(manual: boolean): boolean {
    if (isTransportBusy()) {
        return true;
    }
    const prefs = preferencesStore.value ?? defaultPreferences;
    if (!manual && !prefs.checkForUpdatesAutomatically) {
        return true;
    }
    return Boolean(appUpdateStore.value?.checking);
}

export async function checkForAppUpdate({
    manual = false,
}: CheckForAppUpdateInput = {}): Promise<SourdawAppUpdateCheckResult> {
    const bridge = appUpdateDesktop();
    if (!isDesktopRuntime() || bridge === undefined) {
        return { status: 'unavailable' };
    }

    if (shouldThrottleAppUpdateCheck(manual)) {
        return { status: 'throttled' };
    }

    const currentState = appUpdateStore.value ?? defaultAppUpdateState;
    appUpdateStore.set({ ...currentState, checking: true });

    try {
        const result = await bridge.check({ manual });
        applyUpdateCheckResult(result, manual);
        return result;
    } catch {
        const latestState = appUpdateStore.value ?? defaultAppUpdateState;
        appUpdateStore.set({ ...latestState, checking: false });
        notifyManualUnavailable(manual);
        return { status: 'unavailable' };
    }
}
