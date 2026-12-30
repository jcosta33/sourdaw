import { type MissingMediaItem } from '../../../stores/missingMediaStore';

const TOAST_NAME_LIMIT = 3;

/** The rows' labels for a notification, naming at most a few and counting the rest. */
export function summarizeMissingMediaLabels(items: readonly MissingMediaItem[]): string {
    const labels = items.map((item) => {
        if (item.kind === 'loopStationSlot') {
            return `${item.label} (${item.trackName})`;
        }
        return item.label;
    });
    if (labels.length <= TOAST_NAME_LIMIT) {
        return labels.join(', ');
    }
    const shown = labels.slice(0, TOAST_NAME_LIMIT).join(', ');
    return `${shown} and ${String(labels.length - TOAST_NAME_LIMIT)} more`;
}
