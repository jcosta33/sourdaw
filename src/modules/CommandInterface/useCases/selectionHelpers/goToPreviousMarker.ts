import { captureGestureBeat } from '#/modules/Transport/stores';
import { seekPlayhead } from '#/modules/Transport/useCases';

import { getTimelineStops } from './getTimelineStops';

export function goToPreviousMarker(): void {
    const playhead = captureGestureBeat();
    const previous = getTimelineStops().findLast((beat) => beat < playhead);
    if (previous !== undefined) {
        void seekPlayhead(previous);
    }
}
