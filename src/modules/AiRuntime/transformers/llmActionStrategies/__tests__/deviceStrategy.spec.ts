import { describe, expect, it } from 'vitest';

import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { parseYeastCommandArpPattern } from '#/modules/Project/useCases';

import { foreignCall, projectContext } from '../../../__tests__/trackRoutingDeviceFixture';
import { bridgeDeviceToolCall, deviceActionNames, deviceStrategyRegistry } from '../deviceStrategy';

describe('deviceStrategy', () => {
    it('grounds remove and arp against exact private owner facts on the requested rack', () => {
        registerSupportingServicePorts();
        const base = projectContext.tracks[0]!;
        const context = {
            ...projectContext,
            selectedTrackId: 'track-a',
            tracks: [
                { ...base, id: 'track-a', devices: [{ id: 'device-a', type: 'yeast', bypassed: false }] },
                { ...base, id: 'track-b', devices: [{ id: 'device-b', type: 'yeast', bypassed: false }] },
            ],
        };
        const previous = {
            active: true,
            stepType: 'note',
            noteSelector: { type: 'next' },
            velocity: 100,
            velocityOverride: false,
            gateMul: 1,
            octaveOffset: 0,
            semitoneOffset: 0,
            probability: 1,
            ratchet: 1,
        } as const;
        const requested = { ...previous, velocity: 73, velocityOverride: true };
        const snapshot = {
            id: 'duplicate',
            type: 'arpeggiator',
            name: 'Rack B arp',
            bypassed: false,
            params: { gate: 0.42, pattern_len: 1, pattern_0_velocity: 88 },
        } as const;
        const yeastRacks = [
            {
                deviceId: 'device-a',
                trackId: 'track-a',
                trackFrozen: false,
                processors: [{ id: 'duplicate', bypassed: false }],
                grounding: {
                    deviceId: 'device-a',
                    trackId: 'track-a',
                    trackFrozen: false,
                    processors: [
                        {
                            snapshot: { id: 'duplicate', type: 'chord', name: 'Rack A chord', bypassed: false },
                            arpSteps: null,
                        },
                    ],
                },
            },
            {
                deviceId: 'device-b',
                trackId: 'track-b',
                trackFrozen: false,
                processors: [
                    { id: 'first', bypassed: false },
                    { id: 'duplicate', bypassed: false },
                ],
                grounding: {
                    deviceId: 'device-b',
                    trackId: 'track-b',
                    trackFrozen: false,
                    processors: [
                        { snapshot: { id: 'first', type: 'filter', name: 'First', bypassed: false }, arpSteps: null },
                        { snapshot, arpSteps: [previous] },
                    ],
                },
            },
        ] satisfies NonNullable<Parameters<typeof bridgeDeviceToolCall>[0]['yeastRacks']>;
        const run = (
            name: string,
            args: Record<string, unknown>,
            racks: Parameters<typeof bridgeDeviceToolCall>[0]['yeastRacks'] = yeastRacks
        ) =>
            bridgeDeviceToolCall({
                call: { name, arguments: args },
                context,
                index: 0,
                sectionSignatures: [],
                yeastRacks: racks,
                parseYeastArpPattern: parseYeastCommandArpPattern,
            });
        expect(run('removeYeastProcessor', { deviceId: 'device-b', processorId: 'duplicate' })).toEqual({
            type: 'removeYeastProcessor',
            payload: { deviceId: 'device-b', processorId: 'duplicate', expectedProcessor: snapshot, expectedIndex: 1 },
        });
        expect(
            run('setYeastArpPattern', { deviceId: 'device-b', processorId: 'duplicate', steps: [requested] })
        ).toEqual({
            type: 'setYeastArpPattern',
            payload: { deviceId: 'device-b', processorId: 'duplicate', steps: [requested], expectedSteps: [previous] },
        });
        for (const [name, args] of [
            ['removeYeastProcessor', { deviceId: 'device-b', processorId: 'duplicate', expectedIndex: 0 }],
            ['removeYeastProcessor', { deviceId: '$rack', processorId: 'duplicate' }],
            ['removeYeastProcessor', { deviceId: 'device-b', processorId: '$processor' }],
            ['removeYeastProcessor', { deviceId: 'device-b', processorId: 'missing' }],
            ['setYeastArpPattern', { deviceId: 'device-a', processorId: 'duplicate', steps: [requested] }],
            [
                'setYeastArpPattern',
                { deviceId: 'device-b', processorId: 'duplicate', steps: [requested], expectedSteps: [] },
            ],
            [
                'setYeastArpPattern',
                { deviceId: 'device-b', processorId: 'duplicate', steps: [{ ...requested, probability: 2 }] },
            ],
            [
                'setYeastArpPattern',
                {
                    deviceId: 'device-b',
                    processorId: 'duplicate',
                    steps: [{ ...requested, noteSelector: { type: 'next', index: 1 } }],
                },
            ],
        ] as const) {
            expect(run(name, args)).toMatchObject({ reason: expect.any(String) });
        }
        const ambiguous = [
            yeastRacks[0]!,
            {
                ...yeastRacks[1]!,
                grounding: {
                    ...yeastRacks[1]!.grounding,
                    processors: [...yeastRacks[1]!.grounding.processors, yeastRacks[1]!.grounding.processors[1]!],
                },
            },
        ];
        expect(
            run('removeYeastProcessor', { deviceId: 'device-b', processorId: 'duplicate' }, ambiguous)
        ).toMatchObject({ reason: expect.any(String) });
    });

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

    it('adds and reorders only against the exact owner catalog and saved rack order', () => {
        const base = projectContext.tracks[0]!;
        const context = {
            ...projectContext,
            selectedTrackId: 'track-a',
            tracks: [
                { ...base, id: 'track-a', devices: [{ id: 'device-a', type: 'yeast', bypassed: false }] },
                { ...base, id: 'track-b', devices: [{ id: 'device-b', type: 'yeast', bypassed: false }] },
                {
                    ...base,
                    id: 'track-frozen',
                    frozen: true,
                    devices: [{ id: 'device-frozen', type: 'yeast', bypassed: false }],
                },
                { ...base, id: 'track-other', devices: [{ id: 'device-other', type: 'eq', bypassed: false }] },
            ],
        };
        const processorTypes = [{ type: 'arpeggiator', name: 'Arpeggiator' }] as const;
        const yeastRacks = [
            {
                deviceId: 'device-a',
                trackId: 'track-a',
                trackFrozen: false,
                processorTypes,
                processors: [{ id: 'duplicate', bypassed: false }],
            },
            {
                deviceId: 'device-b',
                trackId: 'track-b',
                trackFrozen: false,
                processorTypes,
                processors: [
                    { id: 'duplicate', bypassed: true },
                    { id: 'second', bypassed: false },
                ],
            },
            { deviceId: 'device-frozen', trackId: 'track-frozen', trackFrozen: true, processorTypes, processors: [] },
            { deviceId: 'device-other', trackId: 'track-other', trackFrozen: false, processorTypes, processors: [] },
        ];
        const processorId = 'yeast-processor-11111111-1111-4111-8111-111111111111';
        const run = (name: string, args: Record<string, unknown>) =>
            bridgeDeviceToolCall({
                call: { name, arguments: args },
                context,
                index: 0,
                sectionSignatures: [],
                yeastRacks,
                mintYeastProcessorId: () => processorId,
            });
        expect(run('addYeastProcessor', { deviceId: 'device-b', type: 'arpeggiator', name: 'Arp' })).toEqual({
            type: 'addYeastProcessor',
            payload: { deviceId: 'device-b', processorId, type: 'arpeggiator', name: 'Arp' },
        });
        expect(run('reorderYeastProcessor', { deviceId: 'device-b', processorId: 'duplicate', toIndex: 1 })).toEqual({
            type: 'reorderYeastProcessor',
            payload: {
                deviceId: 'device-b',
                processorId: 'duplicate',
                toIndex: 1,
                expectedOrder: ['duplicate', 'second'],
            },
        });
        for (const args of [
            { deviceId: 'missing', type: 'arpeggiator', name: 'Arp' },
            { deviceId: 'device-frozen', type: 'arpeggiator', name: 'Arp' },
            { deviceId: 'device-other', type: 'arpeggiator', name: 'Arp' },
            { deviceId: 'device-b', type: 'missing', name: 'Arp' },
            { deviceId: 'device-b', type: 'arpeggiator', name: '  ' },
            { deviceId: 'device-b', type: 'arpeggiator', name: 'Arp', processorId: 'supplied' },
        ]) {
            expect(run('addYeastProcessor', args)).toMatchObject({ reason: expect.any(String) });
        }
        for (const args of [
            { deviceId: 'device-a', processorId: 'second', toIndex: 0 },
            { deviceId: 'device-b', processorId: 'missing', toIndex: 0 },
            { deviceId: 'device-b', processorId: 'duplicate', toIndex: -1 },
            { deviceId: 'device-b', processorId: 'duplicate', toIndex: 2 },
            { deviceId: 'device-b', processorId: 'duplicate', toIndex: 0.5 },
            { deviceId: 'device-b', processorId: '$other', toIndex: 0 },
            { deviceId: '$device', processorId: 'duplicate', toIndex: 0 },
            { deviceId: 'device-b', processorId: 'duplicate', toIndex: 0, expectedOrder: [] },
        ]) {
            expect(run('reorderYeastProcessor', args)).toMatchObject({ reason: expect.any(String) });
        }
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
