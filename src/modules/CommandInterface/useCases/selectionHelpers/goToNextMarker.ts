import { getTransportState, seekPlayhead } from '#/modules/Transport/useCases';

import { getTimelineStops } from './getTimelineStops';

export function goToNextMarker(): void {
    const playhead = getTransportState()?.playheadPosition ?? 0;
    const next = getTimelineStops().find((beat) => beat > playhead);
    if (next !== undefined) {
        void seekPlayhead(next);
    }
}
