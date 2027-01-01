import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import { updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type CrumbsPersistedParamId } from '../models/CrumbsParameterMap';
import { applyCrumbsParamValue, beginCrumbsParamPreview, endCrumbsParamPreview } from '../stores/crumbsStore';

import { cancelCrumbsParamPreview } from './crumbsParamBridge/cancelCrumbsParamPreview';
import { setCrumbsParamImmediate } from './crumbsParamBridge/setCrumbsParamImmediate';
import { setCrumbsParamThrottled } from './crumbsParamBridge/setCrumbsParamThrottled';

/**
 * Move one Crumbs knob, splitting the gesture from its commit.
 *
 * The transient half previews the session store and streams to both the worklet
 * (`updateDeviceParam`) and the native instance (`setCrumbsParamThrottled`); the
 * commit half writes the native instance and dispatches one `setDeviceParameter`
 * through `executeUserAppAction`, which puts the move in an Automerge transaction and
 * on the undo stack. One gesture is one action, one transaction, one undo entry,
 * with no project-truth writes during the drag. The native write stays on both
 * halves because the recorder and the disk-streaming path use that instance;
 * silently desynchronising it would be its own bug. The transient half must never
 * persist directly, so `handleSetDeviceParameter.describe()` snapshots the
 * pre-gesture value and one undo restores the whole sweep.
 *
 * The persisted ids are sent verbatim: the engine matches them as
 * `parse_crumbs_param` names. The session store is written on both halves
 * because the panel is controlled off `crumbsStore`; a field that did not move
 * would snap back mid-drag. The transient branch gates with
 * `resolveEligibleDeviceWriteTarget` because it addresses the engine directly; a
 * device id owned by no track, owned twice, or on a track kind that accepts no
 * device updates has no write target, and pushing anyway writes to whichever
 * device answers first. The commit branch resolves the same way through the
 * action.
 */
export function setCrumbsParamWithAudio(
    deviceId: string,
    paramId: CrumbsPersistedParamId,
    value: number,
    isTransient = false
): void {
    if (!isTransient) {
        endCrumbsParamPreview(deviceId, paramId);
    }
    if (!Number.isFinite(value)) {
        return;
    }

    if (isTransient) {
        beginCrumbsParamPreview(deviceId, paramId);
    }
    applyCrumbsParamValue(deviceId, paramId, value);

    if (isTransient) {
        setCrumbsParamThrottled(deviceId, paramId, value);
        const target = resolveEligibleDeviceWriteTarget(deviceId);
        if (target.status !== 'eligible') {
            return;
        }
        updateDeviceParam(target.trackId, target.deviceId, paramId, value);
        return;
    }

    // Cancel first, then write the native instance immediately. Scheduling the
    // commit through the batcher and cancelling it in the same call would leave
    // the native engine holding the second-to-last drag sample forever.
    cancelCrumbsParamPreview(deviceId, paramId);
    setCrumbsParamImmediate(deviceId, paramId, value);
    void executeUserAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId, paramId, value },
    });
}
