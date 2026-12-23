import {
    type RecordedControllerBuffer,
    recordedControllerTakeState,
} from '../../repositories/webMidi/recordedControllerTakeState';

import { findLiveClip } from './findLiveClip';
import { type RecordedClipSpan } from './planRecordedControllers';

/** One clip an overdub pass recorded into, with the buffer the pass took off the take state. */
export type DetachedOverdubClip = {
    clip: RecordedClipSpan;
    buffer: RecordedControllerBuffer;
};

/**
 * Detach buffers for clips the recorder did not open (overdubs into existing
 * clips) from `recordedControllerTakeState.buffers` so a later recording
 * falling edge cannot see or double-land them.
 *
 * `excludeClipIds` lets a caller committing newly opened clips keep their
 * buffers intact even if `beginRecordedControllerTake` never marked them in
 * `openedClipIds`.
 */
export function detachPendingOverdubPass(excludeClipIds?: ReadonlySet<string>): DetachedOverdubClip[] {
    const { buffers, openedClipIds } = recordedControllerTakeState;
    const pass: DetachedOverdubClip[] = [];

    for (const clipId of [...buffers.keys()]) {
        if (openedClipIds.has(clipId) || excludeClipIds?.has(clipId)) {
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
