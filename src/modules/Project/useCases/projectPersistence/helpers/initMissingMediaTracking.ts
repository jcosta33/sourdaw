import { trackStore } from '#/modules/Arrangement/stores';
import { committedLoopStationStore } from '#/modules/SessionLauncher/stores';

import { missingMediaStore } from '../../../stores/missingMediaStore';
import { projectStore } from '../../../stores/projectStore';

import { publishMissingMediaScan } from './publishMissingMediaScan';

/**
 * Re-scan existing missing-media rows when track or committed loop content changes.
 */
export function initMissingMediaTracking(): () => void {
    const refresh = (): void => {
        if (!projectStore.value || projectStore.value.loading) {
            return;
        }
        if (!missingMediaStore.value?.items.length) {
            return;
        }
        publishMissingMediaScan();
    };

    const stopTracks = trackStore.subscribe(refresh);
    const stopLoopSlots = committedLoopStationStore.subscribe(refresh);
    return () => {
        stopTracks();
        stopLoopSlots();
    };
}
