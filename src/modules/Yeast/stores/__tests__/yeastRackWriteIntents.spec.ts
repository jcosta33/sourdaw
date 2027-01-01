import { describe, expect, it } from 'vitest';

import { type YeastProcessorInfo } from '../../models/YeastState';
import {
    applyRackWriteIntents,
    lastDeviceRackWrite,
    rebaseRackWriteIntents,
    writtenRackDeviceIds,
} from '../yeastRackWriteIntents';

describe('the rack write journal readers', () => {
    const rackOfA: YeastProcessorInfo[] = [{ id: 'a1', type: 'transposer', name: 'a1', bypassed: false }];
    const rackOfB: YeastProcessorInfo[] = [{ id: 'b1', type: 'transposer', name: 'b1', bypassed: false }];

    it('lists every intent device once, in authoring order, whichever kind wrote it', () => {
        expect(
            writtenRackDeviceIds([
                { kind: 'active', sequence: 1, deviceId: 'a', processors: rackOfA, baseProcessors: [] },
                { kind: 'active', sequence: 2, deviceId: 'b', processors: rackOfB, baseProcessors: [] },
                { kind: 'device', sequence: 3, deviceId: 'a', processors: rackOfA, baseProcessors: [] },
                { kind: 'active', sequence: 4, deviceId: null, processors: [], baseProcessors: [] },
            ])
        ).toEqual(['a', 'b']);
    });

    it('reads the last write to a device back after the view moved to another device', () => {
        const intents = [
            { kind: 'active', sequence: 1, deviceId: 'a', processors: rackOfA, baseProcessors: [] },
            { kind: 'active', sequence: 2, deviceId: 'b', processors: rackOfB, baseProcessors: [] },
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
    applyRackWriteIntents(intents, (deviceId, processors) => writes.push([deviceId, processors]));
    return writes;
}

describe('applyRackWriteIntents', () => {
    it('writes every intent under its own device with its own rack, of either kind', () => {
        const writes = recordWrites([
            { kind: 'active', sequence: 1, deviceId: 'A', processors: pending, baseProcessors: [] },
            { kind: 'device', sequence: 2, deviceId: 'B', processors: deviceRack, baseProcessors: [] },
            { kind: 'active', sequence: 3, deviceId: 'C', processors: [], baseProcessors: [] },
        ]);

        expect(writes).toEqual([
            ['A', pending],
            ['B', deviceRack],
            ['C', []],
        ]);
    });

    it('writes nothing for a single active intent without a device', () => {
        expect(
            recordWrites([{ kind: 'active', sequence: 1, deviceId: null, processors: pending, baseProcessors: [] }])
        ).toEqual([]);
    });

    it('writes only each rack of device-only intents, never the pending rack', () => {
        const writes = recordWrites([
            { kind: 'device', sequence: 1, deviceId: 'B', processors: deviceRack, baseProcessors: [] },
            { kind: 'device', sequence: 2, deviceId: 'D', processors: [], baseProcessors: [] },
        ]);

        expect(writes).toEqual([
            ['B', deviceRack],
            ['D', []],
        ]);
    });

    it('keeps an earlier active write when a later active intent has no device', () => {
        const writes = recordWrites([
            { kind: 'active', sequence: 1, deviceId: 'A', processors: pending, baseProcessors: [] },
            { kind: 'active', sequence: 2, deviceId: null, processors: deviceRack, baseProcessors: [] },
        ]);

        expect(writes).toEqual([['A', pending]]);
    });

    it('hands a removal intent to the removal callback while leaving device listings to rack writes', () => {
        const intents = [
            { kind: 'active', sequence: 1, deviceId: 'A', processors: pending, baseProcessors: [] },
            { kind: 'remove', sequence: 2, deviceIds: ['gone'] },
        ] as const;
        const writes: [string, readonly YeastProcessorInfo[]][] = [];
        const removals: (readonly string[])[] = [];

        applyRackWriteIntents(
            intents,
            (deviceId, processors) => writes.push([deviceId, processors]),
            (deviceIds) => removals.push(deviceIds)
        );

        expect(writtenRackDeviceIds(intents)).toEqual(['A']);
        expect(lastDeviceRackWrite(intents, 'A')).toEqual(pending);
        expect(writes).toEqual([['A', pending]]);
        expect(removals).toEqual([['gone']]);
    });
});

describe('rebaseRackWriteIntents', () => {
    const b1: YeastProcessorInfo = { id: 'b1', type: 'transposer', name: 'b1', bypassed: false };
    const b1Renamed: YeastProcessorInfo = { ...b1, name: 'renamed' };
    const b2: YeastProcessorInfo = { id: 'b2', type: 'transposer', name: 'b2', bypassed: false };
    const b2Edited: YeastProcessorInfo = { ...b2, name: 'b2 edited' };

    it('keeps a peer processor the write never saw and advances the base to the merged rack', () => {
        const [rebased] = rebaseRackWriteIntents(
            [{ kind: 'device', sequence: 7, deviceId: 'B', processors: [b1Renamed], baseProcessors: [b1] }],
            () => [b1, b2]
        );

        // The authoring sequence survives the rebase: it orders the write among every owner's writes.
        expect(rebased).toEqual({
            kind: 'device',
            sequence: 7,
            deviceId: 'B',
            processors: [b1Renamed, b2],
            baseProcessors: [b1, b2],
        });
    });

    it('chains writes to one device and keeps other devices apart', () => {
        const rebased = rebaseRackWriteIntents(
            [
                { kind: 'device', sequence: 1, deviceId: 'B', processors: [b1Renamed], baseProcessors: [b1] },
                {
                    kind: 'device',
                    sequence: 2,
                    deviceId: 'B',
                    processors: [b1Renamed, b2Edited],
                    baseProcessors: [b1Renamed, b2],
                },
                { kind: 'device', sequence: 3, deviceId: 'D', processors: [b1], baseProcessors: [] },
            ],
            (deviceId) => (deviceId === 'B' ? [b1, b2] : [])
        );

        expect(rebased[0]).toMatchObject({ processors: [b1Renamed, b2] });
        // The second write leaves b1 as the first wrote it and edits only b2, so b1 stays renamed.
        expect(rebased[1]).toMatchObject({ processors: [b1Renamed, b2Edited] });
        expect(rebased[2]).toMatchObject({ processors: [b1], baseProcessors: [] });
    });

    it('leaves an active intent without a device as it is', () => {
        const active = { kind: 'active', sequence: 1, deviceId: null, processors: [b1], baseProcessors: [] } as const;

        const [rebased] = rebaseRackWriteIntents([active], () => [b2]);

        expect(rebased).toBe(active);
    });

    it('rebases an active intent over the rack a device write to the same device left', () => {
        const added: YeastProcessorInfo = { id: 'added', type: 'transposer', name: 'added', bypassed: false };
        const later: YeastProcessorInfo = { id: 'later', type: 'transposer', name: 'later', bypassed: false };
        const rebased = rebaseRackWriteIntents(
            [
                { kind: 'device', sequence: 1, deviceId: 'B', processors: [b1, added], baseProcessors: [b1] },
                // Authored after the view moved to B, so it saw B's rack without the device write.
                { kind: 'active', sequence: 2, deviceId: 'B', processors: [b1, later], baseProcessors: [b1] },
            ],
            () => [b1]
        );

        // Both writes survive: the active write keeps its own addition rather than replacing the device write's.
        const active = rebased[1];
        if (active?.kind !== 'active') {
            throw new Error('Expected the rebase to keep the active intent');
        }
        expect(active.processors.map((entry) => entry.id).sort()).toEqual(['added', 'b1', 'later']);
    });

    it('rebases an active intent over a peer edit made to its device', () => {
        const [rebased] = rebaseRackWriteIntents(
            [{ kind: 'active', sequence: 4, deviceId: 'B', processors: [b1Renamed], baseProcessors: [b1] }],
            () => [b1, b2]
        );

        expect(rebased).toEqual({
            kind: 'active',
            sequence: 4,
            deviceId: 'B',
            processors: [b1Renamed, b2],
            baseProcessors: [b1, b2],
        });
    });

    it('does not undo a peer change when a rebased write is rebased again over a later rack', () => {
        const b1Peer: YeastProcessorInfo = { ...b1, name: 'peer' };
        const [rebased] = rebaseRackWriteIntents(
            [{ kind: 'device', sequence: 1, deviceId: 'B', processors: [b1, b2Edited], baseProcessors: [b1, b2] }],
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
        const [again] = rebaseRackWriteIntents([rebased], () => [b1PeerAgain, b2, b3]);

        expect(again).toMatchObject({ processors: [b1PeerAgain, b2Edited, b3] });
    });
});
