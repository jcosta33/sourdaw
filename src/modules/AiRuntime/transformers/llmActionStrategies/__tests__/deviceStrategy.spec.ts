import { describe, expect, it } from 'vitest';

import { foreignCall, projectContext } from '../../../__tests__/trackRoutingDeviceFixture';
import { bridgeDeviceToolCall, deviceActionNames, deviceStrategyRegistry } from '../deviceStrategy';

describe('deviceStrategy', () => {
    it('registers exactly the exported device action names', () => {
        expect(new Set(deviceStrategyRegistry.keys())).toEqual(new Set(deviceActionNames));
    });

    it('binds bypass to the exact owner rack and its saved prior state', () => {
        const baseTrack = projectContext.tracks[0]!;
        const context = {
            ...projectContext,
            selectedTrackId: 'track-a',
            tracks: [
                { ...baseTrack, id: 'track-a', devices: [{ id: 'device-a', type: 'yeast', bypassed: false }] },
                { ...baseTrack, id: 'track-b', devices: [{ id: 'device-b', type: 'yeast', bypassed: false }] },
                {
                    ...baseTrack,
                    id: 'track-frozen',
                    frozen: true,
                    devices: [{ id: 'device-frozen', type: 'yeast', bypassed: false }],
                },
                { ...baseTrack, id: 'track-other', devices: [{ id: 'device-other', type: 'eq', bypassed: false }] },
            ],
        };
        const yeastRacks = [
            {
                deviceId: 'device-a',
                trackId: 'track-a',
                trackFrozen: false,
                processors: [{ id: 'duplicate', bypassed: false }],
            },
            {
                deviceId: 'device-b',
                trackId: 'track-b',
                trackFrozen: false,
                processors: [{ id: 'duplicate', bypassed: true }],
            },
            {
                deviceId: 'device-frozen',
                trackId: 'track-frozen',
                trackFrozen: true,
                processors: [{ id: 'duplicate', bypassed: false }],
            },
            {
                deviceId: 'device-other',
                trackId: 'track-other',
                trackFrozen: false,
                processors: [{ id: 'duplicate', bypassed: false }],
            },
        ];
        const run = (args: Record<string, unknown>, racks = yeastRacks) =>
            bridgeDeviceToolCall({
                call: { name: 'setYeastProcessorBypass', arguments: args },
                context,
                index: 0,
                sectionSignatures: [],
                yeastRacks: racks,
            });
        expect(run({ deviceId: 'device-b', processorId: 'duplicate', bypassed: false })).toEqual({
            type: 'setYeastProcessorBypass',
            payload: { deviceId: 'device-b', processorId: 'duplicate', bypassed: false, expectedBypassed: true },
        });
        expect(run({ deviceId: 'device-a', processorId: 'duplicate', bypassed: true })).toEqual({
            type: 'setYeastProcessorBypass',
            payload: { deviceId: 'device-a', processorId: 'duplicate', bypassed: true, expectedBypassed: false },
        });
        for (const args of [
            { deviceId: 'missing', processorId: 'duplicate', bypassed: true },
            { deviceId: 'device-frozen', processorId: 'duplicate', bypassed: true },
            { deviceId: 'device-other', processorId: 'duplicate', bypassed: true },
            { deviceId: 'device-b', processorId: 'missing', bypassed: true },
            { deviceId: 'device-b', bypassed: true },
            { deviceId: '$new', processorId: 'duplicate', bypassed: true },
            { deviceId: 'device-b', processorId: 'duplicate', bypassed: true, expectedBypassed: false },
        ]) {
            expect(run(args)).toMatchObject({ name: 'setYeastProcessorBypass', reason: expect.any(String) });
        }
        expect(run({ deviceId: 'device-b', processorId: 'duplicate', bypassed: true }, [yeastRacks[0]!])).toMatchObject(
            { reason: expect.any(String) }
        );
        expect(
            run({ deviceId: 'device-b', processorId: 'duplicate', bypassed: true }, [
                { ...yeastRacks[1]!, trackId: 'track-other' },
            ])
        ).toMatchObject({ reason: expect.any(String) });
        expect(
            run({ deviceId: 'device-b', processorId: 'duplicate', bypassed: true }, [
                { ...yeastRacks[1]!, trackFrozen: true },
            ])
        ).toMatchObject({ reason: expect.any(String) });
    });

    it('returns null for a name owned by another family', () => {
        expect(
            bridgeDeviceToolCall({ call: foreignCall, context: projectContext, index: 0, sectionSignatures: [] })
        ).toBeNull();
    });

    it('reproduces the removeDevice rejection reason for a missing deviceId', () => {
        expect(
            bridgeDeviceToolCall({
                call: { name: 'removeDevice', arguments: { deviceId: 'missing-device' } },
                context: projectContext,
                index: 6,
                sectionSignatures: [],
            })
        ).toEqual({
            index: 6,
            name: 'removeDevice',
            reason: 'Expected one existing deviceId',
        });
    });
});
