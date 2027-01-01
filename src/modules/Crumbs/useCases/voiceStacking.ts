import { setCrumbsParamWithAudio } from './setCrumbsParamWithAudio';

import type { VoiceStackParams } from '../models/CrumbsTypes';

/**
 * Move one or more voice-stack controls.
 *
 * The three ids are declared descriptor parameters, so the shared knob path
 * (`setCrumbsParamWithAudio`) gives them the session store write, the worklet
 * write through `updateDeviceParam`, the native write, the declared-range clamp,
 * and one undoable `setDeviceParameter` per gesture.
 *
 * `isTransient` is threaded rather than dropped so a drag is one edit: without it
 * every pointer-move that crosses a step would open its own Automerge transaction
 * and undo entry.
 *
 * Fields are addressed one at a time because `Device.parameterValues` is keyed by
 * parameter id; a combined update is three parameter writes on the wire.
 */
export function updateVoiceStack(instanceId: string, updates: Partial<VoiceStackParams>, isTransient = false): void {
    if (updates.stackCount !== undefined) {
        setCrumbsParamWithAudio(instanceId, 'stackCount', updates.stackCount, isTransient);
    }
    if (updates.detuneSpread !== undefined) {
        setCrumbsParamWithAudio(instanceId, 'detuneSpread', updates.detuneSpread, isTransient);
    }
    if (updates.stackSpread !== undefined) {
        setCrumbsParamWithAudio(instanceId, 'stackSpread', updates.stackSpread, isTransient);
    }
}
