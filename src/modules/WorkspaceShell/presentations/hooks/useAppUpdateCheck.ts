import { useEffect } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { checkForAppUpdate } from '../../useCases/appUpdate/checkForAppUpdate';

const INITIAL_IDLE_CHECK_DELAY_MS = 5_000;
const PERIODIC_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function useAppUpdateCheck(): void {
    const autoCheckEnabled = useStoreSelector(
        preferencesStore,
        (prefs) => prefs?.checkForUpdatesAutomatically ?? defaultPreferences.checkForUpdatesAutomatically
    );
    const transportBusy = useStoreSelector(transportStore, (transport) => {
        const current = transport ?? defaultTransportState;
        return current.isPlaying || current.isRecording;
    });
    const recordingStarting = useStoreSelector(recordingStartStore, (active) => active === true);

    useEffect(() => {
        if (!isDesktopRuntime() || !autoCheckEnabled || transportBusy || recordingStarting) {
            return undefined;
        }
        const initialTimer = setTimeout(() => {
            void checkForAppUpdate({ manual: false });
        }, INITIAL_IDLE_CHECK_DELAY_MS);
        const intervalTimer = setInterval(() => {
            void checkForAppUpdate({ manual: false });
        }, PERIODIC_CHECK_INTERVAL_MS);

        return () => {
            clearTimeout(initialTimer);
            clearInterval(intervalTimer);
        };
    }, [autoCheckEnabled, recordingStarting, transportBusy]);
}
