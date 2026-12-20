import { type MaterializableRuntimeAction } from '../../models/ExecutableRuntimeAction';

import { type MaterializationState, type MaterializationStep } from './MaterializationState';

type UnfreezeAction = Extract<MaterializableRuntimeAction, { type: 'unfreezeTrack' }>;

/** An unfreeze joins the batch as proposed; later members read the freeze state it leaves. */
export function materializeFreezeChange(action: UnfreezeAction, state: MaterializationState): MaterializationStep {
    if (state.frozenByTrack.has(action.payload.trackId)) {
        state.frozenByTrack.set(action.payload.trackId, false);
    }
    return { status: 'accepted', actions: [action] };
}
