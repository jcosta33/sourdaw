import { getTransportState, seekPlayhead } from '#/modules/Transport/useCases';

import { getTimelineStops } from './getTimelineStops';

export function goToPreviousMarker(): void {
    const playhead = getTransportState()?.playheadPosition ?? 0;
    const previous = getTimelineStops().findLast((beat) => beat < playhead);
    if (previous !== undefined) {
        void seekPlayhead(previous);
    }
}
