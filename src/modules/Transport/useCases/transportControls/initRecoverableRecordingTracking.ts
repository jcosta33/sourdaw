import { getSettledProjectId, projectStore } from '#/modules/Project/stores';

import {
    defaultRecoveredRecordingsStoreState,
    recoveredRecordingsScanState,
    recoveredRecordingsStore,
} from '../../stores/recoveredRecordingsStore';

import { scanRecoverableRecordings } from './scanRecoverableRecordings';

/**
 * Subscribe to `projectStore` so each settled project load scans OPFS for
 * crash-recovered recordings matching that project and resets while loading.
 */
export function initRecoverableRecordingTracking(): () => void {
    let lastScannedProjectId: string | null = null;

    function syncProject(): void {
        const state = projectStore.value;
        const settledId = getSettledProjectId();
        if (!state || state.loading || settledId === undefined) {
            lastScannedProjectId = null;
            recoveredRecordingsScanState.generation += 1;
            const current = recoveredRecordingsStore.value;
            if (current && (current.projectId !== null || current.takes.length > 0)) {
                recoveredRecordingsStore.set(defaultRecoveredRecordingsStoreState);
            }
            return;
        }
        if (settledId !== lastScannedProjectId) {
            lastScannedProjectId = settledId;
            void scanRecoverableRecordings(settledId);
        }
    }

    function requestSilentScan() {
        return scanRecoverableRecordings(getSettledProjectId() ?? null, { silent: true });
    }
    recoveredRecordingsScanState.requestSilentScan = requestSilentScan;
    const unsubscribe = projectStore.subscribe(syncProject);
    syncProject();
    return () => {
        if (recoveredRecordingsScanState.requestSilentScan === requestSilentScan) {
            recoveredRecordingsScanState.requestSilentScan = null;
        }
        unsubscribe();
    };
}
