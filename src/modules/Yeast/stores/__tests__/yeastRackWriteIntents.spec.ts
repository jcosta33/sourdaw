import { describe, expect, it } from 'vitest';

import { type YeastProcessorInfo } from '../../models/YeastState';
import {
    applyRackWriteIntents,
    lastDeviceRackWrite,
    rebaseDeviceRackWriteIntents,
    writtenRackDeviceIds,
} from '../yeastRackWriteIntents';

describe('the rack write journal readers', () => {
    const rackOfA: YeastProcessorInfo[] = [{ id: 'a1', type: 'transposer', name: 'a1', bypassed: false }];
    const rackOfB: YeastProcessorInfo[] = [{ id: 'b1', type: 'transposer', name: 'b1', bypassed: false }];

    it('lists every intent device once, in authoring order, whichever kind wrote it', () => {
        expect(
            writtenRackDeviceIds([
                { kind: 'active', deviceId: 'a', processors: rackOfA, baseProcessors: [] },
                { kind: 'active', deviceId: 'b', processors: rackOfB, baseProcessors: [] },
                { kind: 'device', deviceId: 'a', processors: rackOfA, baseProcessors: [] },
                { kind: 'active', deviceId: null, processors: [], baseProcessors: [] },
            ])
        ).toEqual(['a', 'b']);
    });

    it('reads the last write to a device back after the view moved to another device', () => {
        const intents = [
            { kind: 'active', deviceId: 'a', processors: rackOfA, baseProcessors: [] },
            { kind: 'active', deviceId: 'b', processors: rackOfB, baseProcessors: [] },
        ] as const;

        expect(lastDeviceRackWrite(intents, 'a')).toEqual(rackOfA);
        expect(lastDeviceRackWrite(intents, 'b')).toEqual(rackOfB);
        expect(lastDeviceRackWrite(intents, 'c')).toBeUndefined();
    });
});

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
    const b2Edited: YeastProcessorInfo = { ...b2, name: 'b2 edited' };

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
                { kind: 'device', deviceId: 'B', processors: [b1Renamed, b2Edited], baseProcessors: [b1Renamed, b2] },
                { kind: 'device', deviceId: 'D', processors: [b1], baseProcessors: [] },
            ],
            (deviceId) => (deviceId === 'B' ? [b1, b2] : [])
        );

        expect(rebased[0]).toBe(active);
        expect(rebased[1]).toMatchObject({ processors: [b1Renamed, b2] });
        // The second write leaves b1 as the first wrote it and edits only b2, so b1 stays renamed.
        expect(rebased[2]).toMatchObject({ processors: [b1Renamed, b2Edited] });
        expect(rebased[3]).toMatchObject({ processors: [b1], baseProcessors: [] });
    });

    it('does not undo a peer change when a rebased write is rebased again over a later rack', () => {
        const b1Peer: YeastProcessorInfo = { ...b1, name: 'peer' };
        const [rebased] = rebaseDeviceRackWriteIntents(
            [{ kind: 'device', deviceId: 'B', processors: [b1, b2Edited], baseProcessors: [b1, b2] }],
            () => [b1Peer, b2]
        );
        if (rebased?.kind !== 'device') {
            throw new Error('Expected a device write');
        }
        expect(rebased.processors).toEqual([b1Peer, b2Edited]);

        // The same write rebased once more, over a rack where the peer renamed b1 again and added b3: the
        // write never touched b1, so the peer's newer name stands rather than the first rebase's.
        const b1PeerAgain: YeastProcessorInfo = { ...b1, name: 'peer again' };
        const b3: YeastProcessorInfo = { id: 'b3', type: 'transposer', name: 'b3', bypassed: false };
        const [again] = rebaseDeviceRackWriteIntents([rebased], () => [b1PeerAgain, b2, b3]);

        expect(again).toMatchObject({ processors: [b1PeerAgain, b2Edited, b3] });
    });
});
