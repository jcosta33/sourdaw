import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { getTransportState } from '#/modules/Transport/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { appUpdateDesktop } from '../../repositories/appUpdateDesktop';
import { appUpdateStore, defaultAppUpdateState } from '../../stores/appUpdateStore';

type CheckForAppUpdateInput = {
    readonly manual?: boolean;
};

const isTransportBusy = (): boolean => {
    const transport = getTransportState();
    return Boolean(transport?.isPlaying || transport?.isRecording);
};

export async function checkForAppUpdate({
    manual = false,
}: CheckForAppUpdateInput = {}): Promise<SourdawAppUpdateCheckResult> {
    const bridge = appUpdateDesktop();
    if (!isDesktopRuntime() || bridge === undefined) {
        return { status: 'unavailable' };
    }

    if (isTransportBusy()) {
        return { status: 'throttled' };
    }

    const prefs = preferencesStore.value ?? defaultPreferences;
    if (!manual && !prefs.checkForUpdatesAutomatically) {
        return { status: 'throttled' };
    }

    const currentState = appUpdateStore.value ?? defaultAppUpdateState;
    if (currentState.checking) {
        return { status: 'throttled' };
    }

    appUpdateStore.set({ ...currentState, checking: true });

    try {
        const result = await bridge.check({ manual });
        const latestState = appUpdateStore.value ?? defaultAppUpdateState;

        if (result.status === 'update-available') {
            const notice: SourdawAppUpdateNotice = {
                currentVersion: result.currentVersion,
                latestVersion: result.latestVersion,
                releaseUrl: result.releaseUrl,
                summaryLines: result.summaryLines,
                ...(result.projectFormatNotice !== undefined
                    ? { projectFormatNotice: result.projectFormatNotice }
                    : {}),
                ...(result.publishedAt !== undefined ? { publishedAt: result.publishedAt } : {}),
            };
            appUpdateStore.set({
                checking: false,
                update: notice,
                dismissedVersion: manual ? null : latestState.dismissedVersion,
            });
            return result;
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
            return result;
        }

        appUpdateStore.set({
            ...latestState,
            checking: false,
        });
        if (result.status === 'unavailable' && manual && !isTransportBusy()) {
            notifyUser('Could not check for updates right now.', 'info');
        }
        return result;
    } catch {
        const latestState = appUpdateStore.value ?? defaultAppUpdateState;
        appUpdateStore.set({
            ...latestState,
            checking: false,
        });
        if (manual && !isTransportBusy()) {
            notifyUser('Could not check for updates right now.', 'info');
        }
        return { status: 'unavailable' };
    }
}
