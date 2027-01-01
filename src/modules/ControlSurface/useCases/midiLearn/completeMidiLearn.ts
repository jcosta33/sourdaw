import { inject } from '#/infra/di/inject';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { midiLearnStore } from '../../stores/midiLearnStore';

/**
 * Complete an armed MIDI Learn by binding the next incoming CC to the armed
 * target.
 *
 * Dispatches `completeMidiLearn` through `executeUserAppAction`: a learned
 * mapping references a `trackId`/`deviceId`/`paramId` — project entities — so
 * it belongs in the Automerge document like every other track/device binding,
 * inside a transaction, on the undo stack. The actual mutation lives in the
 * handler; this function stays a thin dispatcher so its synchronous public
 * signature never has to change.
 *
 * The pre-dispatch guard is a fast, side-effect-free early return: the real
 * callers already gate on `learnState.isLearning` before invoking it, and the
 * handler re-checks authoritatively at execute time, so this only avoids
 * dispatching a no-op action when called directly without that upstream guard.
 */
export const completeMidiLearn = inject({ executeUserAppAction })(
    ({ executeUserAppAction }) =>
        function completeMidiLearn(channel: number, cc: number): void {
            const state = midiLearnStore.value;
            if (!state || !state.isLearning || !state.learningTarget) {
                return;
            }

            void executeUserAppAction({
                type: 'completeMidiLearn',
                payload: { channel, cc, mappingId: `midi-map-${crypto.randomUUID()}` },
            });
        }
);
