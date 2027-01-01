import { type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

import { liveAutomationTargetKey } from './liveAutomationTargetKey';
import { nativeHostedTouchOwners } from './nativeHostedTouchOwners';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';

export function isNativeHostedTouchHeld(target: AudioGraphParameterTarget): boolean {
    const key = liveAutomationTargetKey(target);
    const owner = nativeHostedTouchOwners.get(key);
    if (owner && !owner.isCurrent()) {
        nativeHostedTouchOwners.delete(key);
        nativeLiveAutomationWriter.pendingRearm = { provenAfterBatch: null };
        return false;
    }
    return owner !== undefined;
}
