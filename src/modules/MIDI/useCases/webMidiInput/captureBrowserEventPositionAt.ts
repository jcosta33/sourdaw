import { captureBrowserClockAt, transportStore } from '#/modules/Transport/stores';

import { projectEventPosition } from './projectEventPosition';

/** Observe a browser-only instant on the same pass-aware clock as recording. */
export function captureBrowserEventPositionAt(audioTime: number): { beat: number; passIndex: number } | null {
    const clock = captureBrowserClockAt(audioTime);
    const transport = transportStore.value;
    if (!clock || !transport || clock.audioTimeSeconds === null) {
        return null;
    }
    return projectEventPosition(audioTime, clock, clock.audioTimeSeconds, transport);
}
