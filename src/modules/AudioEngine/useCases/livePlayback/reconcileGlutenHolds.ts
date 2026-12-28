import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

import { matchesGlutenAutomationSlot } from './matchesGlutenAutomationSlot';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';

export function reconcileGlutenHolds(leaves: readonly AudioGraphDeviceParameterTarget[]): void {
    const pass = nativeLiveAutomationWriter.pass;
    if (!pass || leaves.length === 0) {
        return;
    }
    for (const slot of pass.targets.concat(pass.loopTargets ?? [])) {
        if (leaves.some((leaf) => matchesGlutenAutomationSlot(slot, leaf))) {
            slot.queued = [];
        }
    }
    pass.inputs.inheritedHolds = [...pass.inputs.inheritedHolds, ...leaves];
    pass.inputs.revision += 1;
}
