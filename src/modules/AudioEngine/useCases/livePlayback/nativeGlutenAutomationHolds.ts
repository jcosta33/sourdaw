import { isGlutenLeafModulated } from '#/modules/Automation/useCases';

import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

import { isDeviceCarriedByNativeSession } from './isDeviceCarriedByNativeSession';
import { nativeLiveAutomationWriter, type LiveAutomationWriterTarget } from './nativeLiveAutomationWriterState';

function matches(slot: LiveAutomationWriterTarget, leaf: AudioGraphDeviceParameterTarget): boolean {
    const target = slot.target;
    return (
        target.kind === 'device-parameter' &&
        target.trackId === leaf.trackId &&
        target.deviceId === leaf.deviceId &&
        target.parameterId === leaf.parameterId
    );
}

export function eligibleGlutenLeaves(
    trackId: string,
    deviceId: string,
    values: Readonly<Record<string, number>>
): AudioGraphDeviceParameterTarget[] {
    if (!isDeviceCarriedByNativeSession(trackId, deviceId, 'signal-path')) {
        return [];
    }
    return Object.keys(values)
        .filter((paramId) => isGlutenLeafModulated(trackId, deviceId, paramId))
        .map((parameterId) => ({ kind: 'device-parameter', trackId, deviceId, parameterId }));
}

export function queuedGlutenLeaves(
    leaves: readonly AudioGraphDeviceParameterTarget[]
): AudioGraphDeviceParameterTarget[] {
    const pass = nativeLiveAutomationWriter.pass;
    const slots = [...(pass?.targets ?? []), ...(pass?.loopTargets ?? [])];
    return leaves.filter((leaf) => slots.some((slot) => matches(slot, leaf) && slot.queued.length > 0));
}

export function reconcileGlutenHolds(leaves: readonly AudioGraphDeviceParameterTarget[]): void {
    const pass = nativeLiveAutomationWriter.pass;
    if (!pass || leaves.length === 0) {
        return;
    }
    for (const slot of [...pass.targets, ...(pass.loopTargets ?? [])]) {
        if (leaves.some((leaf) => matches(slot, leaf))) {
            slot.queued = [];
        }
    }
    pass.inputs.inheritedHolds = [...pass.inputs.inheritedHolds, ...leaves];
    pass.inputs.revision += 1;
}
