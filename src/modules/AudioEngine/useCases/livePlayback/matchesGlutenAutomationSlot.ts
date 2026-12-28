import { type AudioGraphDeviceParameterTarget } from '../../models/AudioGraphBackend';

import { type LiveAutomationWriterTarget } from './nativeLiveAutomationWriterState';

export function matchesGlutenAutomationSlot(
    slot: LiveAutomationWriterTarget,
    leaf: AudioGraphDeviceParameterTarget
): boolean {
    const target = slot.target;
    return (
        target.kind === 'device-parameter' &&
        target.trackId === leaf.trackId &&
        target.deviceId === leaf.deviceId &&
        target.parameterId === leaf.parameterId
    );
}
