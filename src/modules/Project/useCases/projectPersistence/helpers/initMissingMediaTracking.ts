import { trackStore } from '#/modules/Arrangement/stores';

import { committedLoopSlotsPort } from '../../../ports/committedLoopSlotsPort';
import { missingMediaStore } from '../../../stores/missingMediaStore';
import { projectStore } from '../../../stores/projectStore';

import { publishMissingMediaScan } from './publishMissingMediaScan';

/**
 * Re-scan existing missing-media rows when track or committed loop content changes.
 */
export function initMissingMediaTracking(): () => void {
    function refresh(): void {
        if (!projectStore.value || projectStore.value.loading) {
            return;
        }
        publishMissingMediaScan();
    }

    const stopLoopSlots = committedLoopSlotsPort.subscribe(refresh);
    const stopTracks = trackStore.subscribe(() => {
        if (missingMediaStore.value?.items.length) {
            refresh();
        }
    });
    return () => {
        stopTracks();
        stopLoopSlots();
    };
}
