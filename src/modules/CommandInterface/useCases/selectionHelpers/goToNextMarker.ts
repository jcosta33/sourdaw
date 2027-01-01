import { captureGestureBeat } from '#/modules/Transport/stores';
import { seekPlayhead } from '#/modules/Transport/useCases';

import { getTimelineStops } from './getTimelineStops';

export function goToNextMarker(): void {
    const playhead = captureGestureBeat();
    const next = getTimelineStops().find((beat) => beat > playhead);
    if (next !== undefined) {
        void seekPlayhead(next);
    }
}
