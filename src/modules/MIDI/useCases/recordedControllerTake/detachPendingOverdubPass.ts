import { recordedControllerTakeState } from '../../repositories/webMidi/recordedControllerTakeState';

import { findLiveClip } from './findLiveClip';
import { type DetachedOverdubClip } from './landOverdubPass';

/**
 * Detach buffers for clips the recorder did not open (overdubs into existing
 * clips) from `recordedControllerTakeState.buffers` so a later recording
 * falling edge cannot see or double-land them.
 */
export function detachPendingOverdubPass(): DetachedOverdubClip[] {
    const { buffers, openedClipIds } = recordedControllerTakeState;
    const pass: DetachedOverdubClip[] = [];

    for (const clipId of [...buffers.keys()]) {
        if (openedClipIds.has(clipId)) {
            continue;
        }
        const clip = findLiveClip(clipId);
        const buffer = buffers.get(clipId);
        buffers.delete(clipId);
        if (clip && buffer) {
            pass.push({ clip, buffer });
        }
    }
    return pass;
}
