import { type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

import { liveAutomationTargetKey as targetKey } from './liveAutomationTargetKey';
import { type LiveAutomationWriterTarget } from './nativeLiveAutomationWriterState';

export function refreshNativeLiveAutomationTargets(
    before: readonly LiveAutomationWriterTarget[],
    fresh: readonly LiveAutomationWriterTarget[],
    changed: ReadonlyMap<string, AudioGraphParameterTarget>
): LiveAutomationWriterTarget[] {
    const next = new Map(fresh.map((slot) => [targetKey(slot.target), slot]));
    const result = before.map((slot) => {
        const key = targetKey(slot.target);
        if (!changed.has(key)) {
            return slot;
        }
        return { target: slot.target, writes: next.get(key)?.writes ?? [], cursor: 0, queued: slot.queued };
    });
    const keys = new Set(before.map((slot) => targetKey(slot.target)));
    for (const slot of fresh) {
        if (changed.has(targetKey(slot.target)) && !keys.has(targetKey(slot.target))) {
            result.push(slot);
            keys.add(targetKey(slot.target));
        }
    }
    // A pending apply may introduce a lane that is removed before re-arm.
    // Its inherited cancellation still needs a slot even with no current curve.
    for (const [key, target] of changed) {
        if (!keys.has(key)) {
            result.push({ target, writes: [], cursor: 0, queued: [] });
        }
    }
    return result;
}
