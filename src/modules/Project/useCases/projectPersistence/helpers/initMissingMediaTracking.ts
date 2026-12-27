import { trackStore } from '#/modules/Arrangement/stores';

import { missingMediaStore } from '../../../stores/missingMediaStore';
import { projectStore } from '../../../stores/projectStore';

import { publishMissingMediaScan } from './publishMissingMediaScan';

/**
 * Re-scan missing media on track edits while a loaded project has listed items,
 * so clip renames, moves, track renames, and deletions stay reflected in `missingMediaStore`.
 */
export function initMissingMediaTracking(): () => void {
    return trackStore.subscribe(() => {
        if (!projectStore.value || projectStore.value.loading) {
            return;
        }
        if (!missingMediaStore.value?.items.length) {
            return;
        }
        publishMissingMediaScan();
    });
}
