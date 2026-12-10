import { describe, expect, it } from 'vitest';

import { type YeastProcessorInfo } from '../../models/YeastState';
import { applyRackWriteIntents } from '../yeastRackWriteIntents';

const pending: YeastProcessorInfo[] = [{ id: 'pending-1', type: 'arpeggiator', name: 'Pending', bypassed: false }];
const deviceRack: YeastProcessorInfo[] = [{ id: 'own-1', type: 'transposer', name: 'Own', bypassed: true }];

function recordWrites(intents: Parameters<typeof applyRackWriteIntents>[0]) {
    const writes: [string, readonly YeastProcessorInfo[]][] = [];
    applyRackWriteIntents(intents, pending, (deviceId, processors) => writes.push([deviceId, processors]));
    return writes;
}

describe('applyRackWriteIntents', () => {
    it('writes a device intent under its own rack and the pending rack only for the last active intent', () => {
        const writes = recordWrites([
            { kind: 'active', deviceId: 'A' },
            { kind: 'device', deviceId: 'B', processors: deviceRack },
            { kind: 'active', deviceId: 'C' },
        ]);

        expect(writes).toEqual([
            ['B', deviceRack],
            ['C', pending],
        ]);
    });

    it('writes nothing for a single active intent without a device', () => {
        expect(recordWrites([{ kind: 'active', deviceId: null }])).toEqual([]);
    });

    it('writes only each rack of device-only intents, never the pending rack', () => {
        const writes = recordWrites([
            { kind: 'device', deviceId: 'B', processors: deviceRack },
            { kind: 'device', deviceId: 'D', processors: [] },
        ]);

        expect(writes).toEqual([
            ['B', deviceRack],
            ['D', []],
        ]);
    });

    it('writes nothing for an earlier active intent when the last active intent has no device', () => {
        const writes = recordWrites([
            { kind: 'active', deviceId: 'A' },
            { kind: 'active', deviceId: null },
        ]);

        expect(writes).toEqual([]);
    });
});
