import { captureGestureBeat, transportStore } from '#/modules/Transport/stores';
import { seekPlayhead } from '#/modules/Transport/useCases';

import { getTimelineStops } from './getTimelineStops';

/**
 * Playback moves on after a jump, so a second press would find the same stop again. A stop closer behind
 * than this counts as the one just jumped to.
 */
const JUST_PASSED_BEATS = 2;

export function goToPreviousMarker(): void {
    const playhead = captureGestureBeat();
    const passed = getTimelineStops().filter((beat) => beat < playhead);
    let previous = passed.at(-1);
    if (transportStore.value?.isPlaying) {
        previous = passed.findLast((beat) => playhead - beat >= JUST_PASSED_BEATS) ?? passed[0];
    }
    if (previous !== undefined) {
        void seekPlayhead(previous);
    }
}
