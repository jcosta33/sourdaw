import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

import { matchesGlutenAutomationSlot } from './matchesGlutenAutomationSlot';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';

export function queuedGlutenLeaves(
    leaves: readonly AudioGraphDeviceParameterTarget[]
): AudioGraphDeviceParameterTarget[] {
    const pass = nativeLiveAutomationWriter.pass;
    if (!pass) {
        return [];
    }
    const slots = pass.targets.concat(pass.loopTargets ?? []);
    return leaves.filter((leaf) =>
        slots.some((slot) => matchesGlutenAutomationSlot(slot, leaf) && slot.queued.length > 0)
    );
}
