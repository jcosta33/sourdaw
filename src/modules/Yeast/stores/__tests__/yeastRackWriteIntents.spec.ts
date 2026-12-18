import { describe, expect, it } from 'vitest';

import { type YeastProcessorInfo } from '../../models/YeastState';
import { applyRackWriteIntents, rebaseDeviceRackWriteIntents } from '../yeastRackWriteIntents';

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
            { kind: 'device', deviceId: 'B', processors: deviceRack, baseProcessors: [] },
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
            { kind: 'device', deviceId: 'B', processors: deviceRack, baseProcessors: [] },
            { kind: 'device', deviceId: 'D', processors: [], baseProcessors: [] },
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

describe('rebaseDeviceRackWriteIntents', () => {
    const b1: YeastProcessorInfo = { id: 'b1', type: 'transposer', name: 'b1', bypassed: false };
    const b1Renamed: YeastProcessorInfo = { ...b1, name: 'renamed' };
    const b2: YeastProcessorInfo = { id: 'b2', type: 'transposer', name: 'b2', bypassed: false };

    it('keeps a peer processor the write never saw and advances the base to the merged rack', () => {
        const [rebased] = rebaseDeviceRackWriteIntents(
            [{ kind: 'device', deviceId: 'B', processors: [b1Renamed], baseProcessors: [b1] }],
            () => [b1, b2]
        );

        expect(rebased).toEqual({
            kind: 'device',
            deviceId: 'B',
            processors: [b1Renamed, b2],
            baseProcessors: [b1, b2],
        });
    });

    it('chains writes to one device and leaves active intents and other devices alone', () => {
        const active = { kind: 'active', deviceId: 'A' } as const;
        const rebased = rebaseDeviceRackWriteIntents(
            [
                active,
                { kind: 'device', deviceId: 'B', processors: [b1Renamed], baseProcessors: [b1] },
                { kind: 'device', deviceId: 'B', processors: [], baseProcessors: [b1Renamed] },
                { kind: 'device', deviceId: 'D', processors: [b1], baseProcessors: [] },
            ],
            (deviceId) => (deviceId === 'B' ? [b1, b2] : [])
        );

        expect(rebased[0]).toBe(active);
        expect(rebased[1]).toMatchObject({ processors: [b1Renamed, b2] });
        // The second write removed the first's rack: only b1 goes, the peer's b2 stays.
        expect(rebased[2]).toMatchObject({ processors: [b2] });
        expect(rebased[3]).toMatchObject({ processors: [b1], baseProcessors: [] });
    });
});
