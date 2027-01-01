import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { projectDeviceChainAction } from '../DeviceChainActionProjection';
import { deviceChainProjectorByActionType } from '../DeviceChainProjectorByActionType';
import { BACTERIA_DESCRIPTOR } from '../PluginDescriptors/BacteriaDescriptor';
import { createTrack, type Device } from '../Track';

describe('projectDeviceChainAction', () => {
    it('rejects malformed device-state preconditions instead of projecting an unguarded write', () => {
        const devices: Device[] = [
            { id: 'device', name: 'Device', type: 'bacteria', bypassed: false, parameterValues: {} },
        ];
        const action = {
            type: 'setDeviceState' as const,
            payload: { deviceId: 'device', state: { version: 1, data: {} } },
        };
        for (const precondition of [
            null,
            false,
            {},
            { trackId: '', version: 1, before: null },
            { trackId: 'track', version: 1 },
            { trackId: 'track', version: 2, before: null },
            { trackId: 'track', version: 1, before: { version: 1 } },
            { trackId: 'track', version: 1, before: null, extra: true },
            { trackId: 'track', version: 1, before: { version: 1, data: {}, extra: true } },
        ]) {
            Reflect.set(action.payload, 'precondition', precondition);
            expect(projectDeviceChainAction('track', devices, action, [])).toBeNull();
        }
        Reflect.set(action.payload, 'precondition', { trackId: 'track', version: 1, before: null });
        Reflect.set(action.payload.state.data, 'invalid', [undefined]);
        expect(projectDeviceChainAction('track', devices, action, [])).toBeNull();
        Reflect.deleteProperty(action.payload.state.data, 'invalid');
        for (const target of [action.payload, action.payload.state]) {
            for (const key of [Symbol('extra'), 'hidden']) {
                Object.defineProperty(target, key, { value: true, configurable: true });
                expect(projectDeviceChainAction('track', devices, action, [])).toBeNull();
                Reflect.deleteProperty(target, key);
            }
        }
        const precondition = { trackId: 'track', version: 1.5, before: null };
        action.payload.state.version = 1.5;
        Reflect.set(action.payload, 'precondition', precondition);
        expect(projectDeviceChainAction('track', devices, action, [])?.[0]?.deviceState).toEqual(action.payload.state);
        for (const key of [Symbol('extra'), 'hidden']) {
            Object.defineProperty(precondition, key, { value: true, configurable: true });
            expect(projectDeviceChainAction('track', devices, action, [])).toBeNull();
            Reflect.deleteProperty(precondition, key);
        }
        Reflect.deleteProperty(action.payload, 'precondition');
        expect(projectDeviceChainAction('track', devices, action, [])?.[0]?.deviceState).toEqual(action.payload.state);
    });
    it('has a projector for exactly the device-chain actions', () => {
        const projectingEntries = Object.entries(deviceChainProjectorByActionType).filter(
            ([, project]) => project !== null
        );
        const projecting = projectingEntries.map(([type]) => type).sort();
        expect(projecting).toEqual(
            [
                'addDevice',
                'removeDevice',
                'reorderDevices',
                'restorePresetDeviceChain',
                'restoreDevice',
                'setDeviceParameter',
                'setDeviceState',
                'setFermenterPatch',
                'setLevainIdentity',
                'setToasterFactoryKit',
                'setBacteriaFactoryPatch',
            ].sort()
        );
    });

    it('gates projectDeviceChainAction: a device action projects and an unlisted action returns null', () => {
        const track = createTrack({ id: 'track-1', kind: 'midi', name: 'Track' });
        const projected = projectDeviceChainAction(
            track.id,
            track.devices,
            { type: 'removeDevice', payload: { deviceId: 'missing' } },
            []
        );
        expect(projected).toEqual(track.devices);
        expect(
            projectDeviceChainAction(
                track.id,
                track.devices,
                { type: 'selectTrack', payload: { trackId: 'track-1' } },
                []
            )
        ).toBeNull();
    });

    describe('projects each remaining device-chain action', () => {
        const a: Device = { id: 'a', name: 'A', type: 'a-type', bypassed: false, parameterValues: { gain: 0.5 } };
        const b: Device = { id: 'b', name: 'B', type: 'b-type', bypassed: false, parameterValues: {} };
        const chain = [a, b];
        const state = { version: 1, data: { x: 1 } };
        const expectedBefore = { id: 't', kind: 'midi' as const, devices: [] };
        const cases: { label: string; action: AppAction; expected: Device[] | null }[] = [
            {
                label: 'addDevice appends after the last device',
                action: { type: 'addDevice', payload: { trackId: 't', deviceType: 'new-type', deviceId: 'c' } },
                expected: [a, b, { id: 'c', name: 'new-type', type: 'new-type', bypassed: false, parameterValues: {} }],
            },
            {
                label: 'reorderDevices moves the device to the target index',
                action: {
                    type: 'reorderDevices',
                    payload: { trackId: 't', deviceId: 'a', targetIndex: 1, expectedBefore },
                },
                expected: [b, a],
            },
            {
                label: 'restorePresetDeviceChain replaces the chain',
                action: {
                    type: 'restorePresetDeviceChain',
                    payload: { trackId: 't', expectedBefore, expectedFrozen: false, replacementDevices: [b] },
                },
                expected: [b],
            },
            {
                label: 'restoreDevice inserts the snapshot at its index',
                action: {
                    type: 'restoreDevice',
                    payload: { trackId: 't', deviceIndex: 1, deviceSnapshot: { ...b, id: 'r' } },
                },
                expected: [a, { ...b, id: 'r' }, b],
            },
            {
                label: 'setDeviceParameter writes the value',
                action: { type: 'setDeviceParameter', payload: { deviceId: 'a', paramId: 'gain', value: 0.9 } },
                expected: [{ ...a, parameterValues: { gain: 0.9 } }, b],
            },
            {
                label: 'setDeviceState writes the state',
                action: { type: 'setDeviceState', payload: { deviceId: 'b', state } },
                expected: [a, { ...b, deviceState: state }],
            },
            {
                label: 'setGlutenFactoryPreset takes the default and projects nothing',
                action: {
                    type: 'setGlutenFactoryPreset',
                    payload: {
                        trackId: 't',
                        deviceId: 'a',
                        deviceIds: ['a', 'b'],
                        presetId: 'p',
                        before: {},
                        after: {},
                    },
                },
                expected: null,
            },
        ];
        it.each(cases)('$label', ({ action, expected }) => {
            const original = structuredClone(chain);
            expect(projectDeviceChainAction('t', chain, action, [])).toEqual(expected);
            expect(chain).toEqual(original);
        });
    });

    it('projects a Fermenter patch while preserving unrelated device and parameter state', () => {
        const before = { version: 1, data: { patch: 'before' } };
        const after = { version: 1, data: { patch: 'after' } };
        const source: Device[] = [
            {
                id: 'fermenter',
                name: 'Fermenter',
                type: 'fermenter',
                bypassed: false,
                parameterValues: { mix: 0.2, untouched: 0.7 },
                deviceState: before,
            },
            { id: 'neighbor', name: 'Neighbor', type: 'other', bypassed: true, parameterValues: { gain: 0.4 } },
        ];
        const original = structuredClone(source);
        const action = {
            type: 'setFermenterPatch',
            payload: {
                deviceId: 'fermenter',
                before,
                after,
                expectedCurrent: before,
                beforeProject: { deviceState: before, parameterValues: { mix: 0.2 } },
                expectedProject: { deviceState: before, parameterValues: { mix: 0.2 } },
                afterProject: { deviceState: after, parameterValues: { mix: 0.8 } },
                expectedTrackId: 'track-1',
                expectedDeviceIds: ['fermenter', 'neighbor'],
                expectedTrackFrozen: false,
                label: 'Change patch',
            },
        } satisfies AppAction;

        expect(projectDeviceChainAction('track-1', source, action, [])).toEqual([
            { ...original[0], deviceState: after, parameterValues: { mix: 0.8, untouched: 0.7 } },
            original[1],
        ]);
        expect(source).toEqual(original);
    });

    it('projects Levain identity only for the captured owner, chain, and prior state', () => {
        const beforeChunk = { version: 1, data: { instrumentId: 'before' } };
        const afterChunk = { version: 1, data: { instrumentId: 'after' } };
        const levain: Device = {
            id: 'levain',
            name: 'Levain',
            type: DEVICE_TYPE_IDS.levain,
            bypassed: false,
            deviceState: beforeChunk,
            parameterValues: { removed: 0.2, untouched: 0.7 },
        };
        const neighbor: Device = {
            id: 'neighbor',
            name: 'Neighbor',
            type: 'other',
            bypassed: true,
            parameterValues: { gain: 0.4 },
        };
        const action = {
            type: 'setLevainIdentity',
            payload: {
                kind: 'instrument',
                trackId: 'track-1',
                deviceId: 'levain',
                deviceIds: ['levain', 'neighbor'],
                label: 'Load instrument',
                missingDeviceState: { version: 1, data: { instrumentId: 'violin-1' } },
                before: { deviceState: beforeChunk, parameterValues: { removed: 0.2, added: null } },
                after: { deviceState: afterChunk, parameterValues: { removed: null, added: 0.5 } },
            },
        } satisfies AppAction;
        const source = [levain, neighbor];
        const original = structuredClone(source);

        expect(projectDeviceChainAction('track-1', source, action, [])).toEqual([
            { ...levain, deviceState: afterChunk, parameterValues: { added: 0.5, untouched: 0.7 } },
            neighbor,
        ]);
        expect(projectDeviceChainAction('other-owner', source, action, [])).toBeNull();
        expect(source).toEqual(original);
        const expertSource = [
            { ...levain, deviceState: { ...beforeChunk, data: { ...beforeChunk.data, disclosureTier: 'expert' } } },
            neighbor,
        ];
        expect(projectDeviceChainAction('track-1', expertSource, action, [])?.[0]?.deviceState).toEqual({
            ...afterChunk,
            data: { ...afterChunk.data, disclosureTier: 'expert' },
        });

        const staleChains: Device[][] = [
            [neighbor],
            [neighbor, levain],
            [{ ...levain, type: 'other' }, neighbor],
            [{ ...levain, deviceState: afterChunk }, neighbor],
            [{ ...levain, parameterValues: { ...levain.parameterValues, removed: 0.4 } }, neighbor],
            [{ ...levain, parameterValues: { ...levain.parameterValues, added: 0.5 } }, neighbor],
        ];
        for (const chain of staleChains) {
            const originalChain = structuredClone(chain);
            expect(projectDeviceChainAction('track-1', chain, action, [])).toBeNull();
            expect(chain).toEqual(originalChain);
        }
    });

    it('projects recorded Bacteria creation values without filling an absent revision', () => {
        const legacy = {
            type: 'addDevice',
            payload: { trackId: 't', deviceId: 'b', deviceType: 'bacteria' },
        } satisfies AppAction;
        const current = {
            ...legacy,
            payload: { ...legacy.payload, initialBacteriaLinearCrossoverRevision: 2 },
        } satisfies AppAction;
        const oldDevice = projectDeviceChainAction('t', [], legacy, [BACTERIA_DESCRIPTOR])?.[0];
        const newDevice = projectDeviceChainAction('t', [], current, [BACTERIA_DESCRIPTOR])?.[0];
        expect(oldDevice?.parameterValues).not.toHaveProperty('linearCrossoverRevision');
        expect(newDevice?.parameterValues.linearCrossoverRevision).toBe(2);
        expect(newDevice?.parameterValues.mix).toBe(oldDevice?.parameterValues.mix);
    });

    it('projects a factory kit after a captured Toaster insertion', () => {
        const trackId = 'track-1';
        const toaster: Device = {
            id: 'toaster',
            name: DEVICE_TYPE_IDS.toaster,
            type: DEVICE_TYPE_IDS.toaster,
            bypassed: false,
            parameterValues: {},
        };
        const before = { version: 1, data: { kit: { name: 'Plain Bread', voiceCalibration: 'balanced' } } };
        const after = { version: 1, data: { kit: { name: 'Sourdough 808', voiceCalibration: 'balanced' } } };
        const bareInsert = {
            type: 'addDevice',
            payload: { trackId, deviceType: toaster.type, deviceId: toaster.id },
        } satisfies AppAction;
        const capturedInsert = {
            ...bareInsert,
            payload: { ...bareInsert.payload, initialDeviceState: before },
        } satisfies AppAction;
        const loadKit = {
            type: 'setToasterFactoryKit',
            payload: {
                trackId,
                deviceId: toaster.id,
                deviceIds: [toaster.id],
                label: 'Load kit',
                before,
                after,
            },
        } satisfies AppAction;

        const inserted = projectDeviceChainAction(trackId, [], capturedInsert, []);
        if (!inserted) {
            throw new Error('Expected the captured Toaster insertion to project');
        }
        expect(projectDeviceChainAction(trackId, inserted, loadKit, [])).toStrictEqual([
            { ...toaster, deviceState: after },
        ]);
        expect(inserted).toStrictEqual([{ ...toaster, deviceState: before }]);
        expect(inserted[0]?.deviceState?.data.kit).not.toBe(before.data.kit);
        expect(projectDeviceChainAction(trackId, [], bareInsert, [])).toStrictEqual([toaster]);
    });

    it('rejects a Toaster kit when the device type, chain order, or prior kit is stale', () => {
        const before = { version: 1, data: { kit: 'before' } };
        const after = { version: 1, data: { kit: 'after' } };
        const toaster: Device = {
            id: 'toaster',
            name: 'Toaster',
            type: DEVICE_TYPE_IDS.toaster,
            bypassed: false,
            parameterValues: { volume: 0.5 },
            deviceState: before,
        };
        const neighbor: Device = {
            id: 'neighbor',
            name: 'Neighbor',
            type: 'other',
            bypassed: false,
            parameterValues: { gain: 0.4 },
        };
        const action = {
            type: 'setToasterFactoryKit',
            payload: {
                trackId: 'track-1',
                deviceId: 'toaster',
                deviceIds: ['toaster', 'neighbor'],
                label: 'Load kit',
                before,
                after,
            },
        } satisfies AppAction;
        const cases: Device[][] = [
            [{ ...toaster, type: 'other' }, neighbor],
            [neighbor, toaster],
            [{ ...toaster, deviceState: { version: 1, data: { kit: 'different' } } }, neighbor],
        ];

        for (const source of cases) {
            const original = structuredClone(source);
            expect(projectDeviceChainAction('track-1', source, action, [])).toBeNull();
            expect(source).toEqual(original);
        }
    });

    it('projects only the captured Bacteria leaves and chunk with their exact presence', () => {
        const state = { version: 1, data: { modAssignments: [] } };
        const device: Device = {
            id: 'bacteria',
            type: DEVICE_TYPE_IDS.bacteria,
            name: 'Bacteria',
            bypassed: false,
            parameterValues: { band2_bitDepth: 4, bitDepth: 11, crossoverFreq4: 7100 },
            deviceState: state,
        };
        const action = {
            type: 'setBacteriaFactoryPatch',
            payload: {
                trackId: 'track-1',
                deviceId: device.id,
                deviceIds: [device.id],
                label: 'Load Bitcrush Cascade',
                before: { name: 'Bitcrush Cascade', deviceState: state, parameterValues: { band2_bitDepth: 4 } },
                after: { name: 'Init', deviceState: null, parameterValues: { band2_bitDepth: null } },
                deviceStateDataKeys: ['modAssignments'],
            },
        } satisfies AppAction;

        expect(projectDeviceChainAction('track-1', [device], action, [])).toEqual([
            {
                id: device.id,
                type: device.type,
                name: device.name,
                bypassed: false,
                parameterValues: {
                    bitDepth: 11,
                    crossoverFreq4: 7100,
                },
            },
        ]);
        expect(projectDeviceChainAction('track-1', [{ ...device, type: 'other' }], action, [])).toBeNull();
        const peer = { ...device, parameterValues: { ...device.parameterValues, band2_bitDepth: 9 } };
        expect(projectDeviceChainAction('track-1', [peer], action, [])).toBeNull();
    });

    it('projects a Bacteria factory patch across a snapshot-only sibling change and conflicts on a routing change', () => {
        const routed = { sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false };
        const nextRoute = { sourceId: 'lfo1', targetParam: 'mix', amount: 0.7, bipolar: true };
        const beforeSnapshots = [{ id: 'A', name: 'A', paramValues: { mix: 0.2 } }];
        const movedSnapshots = [{ id: 'A', name: 'A', paramValues: { mix: 0.9 } }];
        const beforeState = { version: 1, data: { modAssignments: [routed], snapshots: beforeSnapshots } };
        const afterState = { version: 1, data: { modAssignments: [nextRoute], snapshots: movedSnapshots } };
        const device: Device = {
            id: 'bacteria',
            type: DEVICE_TYPE_IDS.bacteria,
            name: 'Bacteria',
            bypassed: false,
            parameterValues: { band2_bitDepth: 4, bitDepth: 11 },
            deviceState: { version: 1, data: { modAssignments: [routed], snapshots: movedSnapshots } },
        };
        const action = {
            type: 'setBacteriaFactoryPatch',
            payload: {
                trackId: 'track-1',
                deviceId: device.id,
                deviceIds: [device.id],
                label: 'Load Bitcrush Cascade',
                before: {
                    name: 'Bitcrush Cascade',
                    deviceState: beforeState,
                    parameterValues: { band2_bitDepth: 4 },
                },
                after: { name: 'Init', deviceState: afterState, parameterValues: { band2_bitDepth: null } },
                deviceStateDataKeys: ['modAssignments'],
            },
        } satisfies AppAction;

        expect(projectDeviceChainAction('track-1', [device], action, [])).toEqual([
            {
                id: device.id,
                type: device.type,
                name: device.name,
                bypassed: false,
                parameterValues: { bitDepth: 11 },
                deviceState: { version: 1, data: { modAssignments: [nextRoute], snapshots: movedSnapshots } },
            },
        ]);
        const divergedRoute = {
            ...device,
            deviceState: {
                version: 1,
                data: { modAssignments: [{ ...routed, amount: 0.8 }], snapshots: movedSnapshots },
            },
        };
        expect(projectDeviceChainAction('track-1', [divergedRoute], action, [])).toBeNull();
    });

    it('projects a legacy Bacteria factory patch without a recorded scope on the owner-owned field only', () => {
        const routed = { sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false };
        const nextRoute = { sourceId: 'lfo1', targetParam: 'mix', amount: 0.7, bipolar: true };
        const movedSnapshots = [{ id: 'A', name: 'A', paramValues: { mix: 0.9 } }];
        const beforeState = { version: 1, data: { modAssignments: [routed] } };
        const afterState = { version: 1, data: { modAssignments: [nextRoute] } };
        const device: Device = {
            id: 'bacteria',
            type: DEVICE_TYPE_IDS.bacteria,
            name: 'Bacteria',
            bypassed: false,
            parameterValues: { band2_bitDepth: 4, bitDepth: 11 },
            deviceState: { version: 1, data: { modAssignments: [routed], snapshots: movedSnapshots } },
        };
        const action = {
            type: 'setBacteriaFactoryPatch',
            payload: {
                trackId: 'track-1',
                deviceId: device.id,
                deviceIds: [device.id],
                label: 'Load Bitcrush Cascade',
                before: {
                    name: 'Bitcrush Cascade',
                    deviceState: beforeState,
                    parameterValues: { band2_bitDepth: 4 },
                },
                after: { name: 'Init', deviceState: afterState, parameterValues: { band2_bitDepth: null } },
            },
        } satisfies AppAction;

        expect(projectDeviceChainAction('track-1', [device], action, [])).toEqual([
            {
                id: device.id,
                type: device.type,
                name: device.name,
                bypassed: false,
                parameterValues: { bitDepth: 11 },
                deviceState: { version: 1, data: { modAssignments: [nextRoute], snapshots: movedSnapshots } },
            },
        ]);
    });
});
