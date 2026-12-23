import { executeAppAction } from '#/modules/Command/useCases';

import { type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';
import { pendingOverdubLandings } from '../../repositories/webMidi/pendingOverdubLandings';
import {
    type RecordedControllerBuffer,
    recordedControllerTakeState,
} from '../../repositories/webMidi/recordedControllerTakeState';

import { planOverdubPass } from './planOverdubPass';
import { type RecordedClipSpan } from './planRecordedControllers';
import { reportOverdubPassFailure } from './reportOverdubPassFailure';

/** One clip an overdub pass recorded into, with the buffer the pass took off the take state. */
export type DetachedOverdubClip = {
    clip: RecordedClipSpan;
    buffer: RecordedControllerBuffer;
};

async function land(pass: readonly DetachedOverdubClip[]): Promise<void> {
    let clips: OverdubControllerRowsSnapshot[] | null = null;
    try {
        clips = planOverdubPass(pass);
        if (clips.length > 0) {
            await executeAppAction({ type: 'appendOverdubControllers', payload: { clips } });
        }
    } catch (error: unknown) {
        reportOverdubPassFailure(pass, clips, error);
    }
}

/**
 * Land the rows an overdub pass recorded as ONE undoable action, so Undo
 * removes the pass's controllers and bends together and Redo puts the same rows
 * back. A pass with no rows adds no history entry.
 *
 * Passes land one after another in the order they ended, and a pass plans its
 * registered-parameter declarations (`interleaveRegisteredStateDeclarations`)
 * only when its turn comes, against the rows the clip holds then: the action
 * waits behind the snapshot transaction queue, and an earlier pass that is
 * refused must leave no trace in the declarations of the next.
 *
 * A refused or failed pass is logged, reported to the musician, and dropped rather than thrown: the
 * caller is the transport stop, and a controller fault must not cost the
 * musician the notes of the take. The returned promise never rejects.
 */
export function landOverdubPass(pass: readonly DetachedOverdubClip[]): Promise<void> {
    if (pass.length === 0) {
        return Promise.resolve();
    }
    const landing = recordedControllerTakeState.overdubLanding.then(() => land(pass));
    recordedControllerTakeState.overdubLanding = landing;
    // The stop that ended this take is not done until the pass has landed or been refused.
    pendingOverdubLandings.track(landing);
    return landing;
}
