import { decodeArpPatternParams } from '../models/ArpPattern';

import { readYeastDeviceRack } from './readYeastDeviceRack';

/** Private saved preimages for exact-device command grounding. */
export function readYeastDeviceGrounding(deviceId: string) {
    if (!deviceId.trim()) {
        return null;
    }
    const rack = readYeastDeviceRack(deviceId);
    if (!rack) {
        return null;
    }
    return {
        deviceId,
        processors: rack.processors.map((processor) => ({
            snapshot: structuredClone(processor),
            arpSteps: processor.type === 'arpeggiator' ? decodeArpPatternParams(processor.params) : null,
        })),
    };
}
