import { describe, expect, it, vi, beforeEach } from 'vitest';

import { TrackDummy } from '../../__tests__/TrackDummy';
import { getPluginById } from '../../models/DeviceParameter';
import { BACTERIA_DESCRIPTOR } from '../../models/PluginDescriptors/BacteriaDescriptor';
import { CRUST_DESCRIPTOR } from '../../models/PluginDescriptors/CrustDescriptor';
import { FERMENTER_DESCRIPTOR } from '../../models/PluginDescriptors/FermenterDescriptor';
import { GRINDER_DESCRIPTOR } from '../../models/PluginDescriptors/GrinderDescriptor';
import { runtimeGraphTopology, type RuntimeGraphTopologyNode } from '../runtimeGraphTopology';

const mocks = vi.hoisted(() => ({
    getAllTracks: vi.fn(),
}));

vi.mock('../../repositories/track/getAllTracks', () => ({
    getAllTracks: mocks.getAllTracks,
}));

function declaredControlIds(deviceType: string): string[] {
    const descriptor = getPluginById(deviceType);
    if (!descriptor) {
        throw new Error(`Missing descriptor for ${deviceType}`);
    }
    return descriptor.parameters.map(({ id }) => id).sort((left, right) => left.localeCompare(right));
}

function currentTracks() {
    const source = TrackDummy.create({
        id: 'source',
        kind: 'audio',
        devices: [
            {
                id: 'compressor',
                name: 'Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: { ratio: 4, attack: 20 },
            },
        ],
    });
    const target = TrackDummy.create({ id: 'target', kind: 'bus' });
    mocks.getAllTracks.mockReturnValue([source, target]);
    return { source, target };
}

function currentTopology(): readonly RuntimeGraphTopologyNode[] {
    const { source, target } = currentTracks();
    return [runtimeGraphTopology.createNode(source), runtimeGraphTopology.createNode(target)];
}

function webAudioTopology(): readonly RuntimeGraphTopologyNode[] {
    const { source, target } = currentTracks();
    return [runtimeGraphTopology.createWebAudioNode(source), runtimeGraphTopology.createWebAudioNode(target)];
}

describe('runtime graph project topology', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('derives the canonical node from owner track/device facts', () => {
        const [source] = currentTopology();

        expect(source).toEqual({
            id: 'source',
            kind: 'audio',
            devices: [{ id: 'compressor', type: 'builtin-compressor', parameterIds: ['attack', 'ratio'] }],
        });
        expect(runtimeGraphTopology.matchesCurrentProject(currentTopology())).toBe(false);
        expect(runtimeGraphTopology.matchesCurrentProject(webAudioTopology())).toBe(true);
    });

    it.each([
        [
            'node kind',
            (nodes: readonly RuntimeGraphTopologyNode[]) => [{ ...nodes[0]!, kind: 'midi' as const }, nodes[1]!],
        ],
        [
            'device factory type',
            (nodes: readonly RuntimeGraphTopologyNode[]) => [
                {
                    ...nodes[0]!,
                    devices: [
                        {
                            id: 'compressor',
                            type: 'builtin-limiter',
                            parameterIds: declaredControlIds('builtin-compressor'),
                        },
                    ],
                },
                nodes[1]!,
            ],
        ],
        [
            'missing parameter id',
            (nodes: readonly RuntimeGraphTopologyNode[]) => [
                {
                    ...nodes[0]!,
                    devices: [
                        {
                            id: 'compressor',
                            type: 'builtin-compressor',
                            parameterIds: declaredControlIds('builtin-compressor').slice(1),
                        },
                    ],
                },
                nodes[1]!,
            ],
        ],
        [
            'extra parameter id',
            (nodes: readonly RuntimeGraphTopologyNode[]) => [
                {
                    ...nodes[0]!,
                    devices: [
                        {
                            id: 'compressor',
                            type: 'builtin-compressor',
                            parameterIds: [...declaredControlIds('builtin-compressor'), 'threshold'].sort(
                                (left, right) => left.localeCompare(right)
                            ),
                        },
                    ],
                },
                nodes[1]!,
            ],
        ],
    ])('rejects changed %s', (_label, mutate) => {
        const topology = webAudioTopology();

        expect(runtimeGraphTopology.matchesCurrentProject(mutate(topology))).toBe(false);
    });
    it.each([
        'builtin-synth',
        'synth',
        'builtin-synth-strings',
        'builtin-drum-kit',
        'drum-kit',
        'builtin-drum-machine-808',
        'yeast',
    ])('keeps %s in guarded project identity but excludes it only from Web Audio', (type) => {
        const track = TrackDummy.create({
            kind: 'midi',
            devices: [
                { id: 'instrument', name: 'Instrument', type, bypassed: false, parameterValues: { cutoff: 0.5 } },
                { id: 'effect', name: 'Crust', type: 'crust', bypassed: false, parameterValues: { ceiling: -1 } },
            ],
        });
        mocks.getAllTracks.mockReturnValue([track]);
        const project = runtimeGraphTopology.createNode(track);
        const webAudio = runtimeGraphTopology.createWebAudioNode(track);
        expect(project.devices.map((device) => device.id)).toEqual(['instrument', 'effect']);
        expect(project.devices[1]?.parameterIds).toEqual(['ceiling']);
        const crustIds = CRUST_DESCRIPTOR.parameters.map(({ id }) => id).sort((a, b) => a.localeCompare(b));
        expect(webAudio.devices).toEqual([{ id: 'effect', type: 'crust', parameterIds: crustIds }]);
        expect(runtimeGraphTopology.matchesNode(track, project)).toBe(true);
        expect(runtimeGraphTopology.matchesNode(track, webAudio)).toBe(false);
        expect(runtimeGraphTopology.matchesCurrentProject([webAudio])).toBe(true);
        expect(runtimeGraphTopology.matchesCurrentProject([project])).toBe(false);
    });

    it.each([2, 3, 2.00000001, undefined])(
        'projects Bacteria construction key only for revision %s without altering project values',
        (revision) => {
            const parameterValues: Record<string, number> = { mix: 0.5 };
            if (revision !== undefined) {
                parameterValues.linearCrossoverRevision = revision;
            }
            const track = TrackDummy.create({
                devices: [{ id: 'b', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }],
            });
            const original = structuredClone(parameterValues);
            const expected = revision === 2 ? ['linearCrossoverRevision', 'mix'] : ['mix'];
            expect(runtimeGraphTopology.createNode(track).devices[0]?.parameterIds).toEqual(expected);
            const webIds = BACTERIA_DESCRIPTOR.parameters.map(({ id }) => id);
            if (revision === 2) {
                webIds.push('linearCrossoverRevision');
            }
            webIds.sort((left, right) => left.localeCompare(right));
            expect(runtimeGraphTopology.createWebAudioNode(track).devices[0]?.parameterIds).toEqual(webIds);
            expect(track.devices[0]?.parameterValues).toEqual(original);
        }
    );

    it('keeps the Grinder Web Audio shape stable when a preset persists additional fields', () => {
        const defaults = Object.fromEntries(
            GRINDER_DESCRIPTOR.parameters.map(({ id, defaultValue }) => [id, defaultValue])
        );
        const declaredIds = Object.keys(defaults).sort((left, right) => left.localeCompare(right));
        const grinder = { id: 'grinder-1', type: 'grinder', name: 'Grinder', bypassed: false };
        const hosted = {
            id: 'hosted-1',
            type: 'external-plugin',
            name: 'Hosted effect',
            bypassed: false,
            externalInstanceId: 'instance-1',
            parameterValues: { mix: 0.5 },
        };
        const beforePreset = TrackDummy.create({
            devices: [{ ...grinder, parameterValues: defaults }, hosted],
        });
        const afterPreset = TrackDummy.create({
            devices: [
                { ...grinder, parameterValues: { ...defaults, gain: 3, gateEnabled: 0, mic1Enabled: 1 } },
                hosted,
            ],
        });
        const expected = {
            id: beforePreset.id,
            kind: beforePreset.kind,
            devices: [
                { id: grinder.id, type: grinder.type, parameterIds: declaredIds },
                {
                    id: hosted.id,
                    type: hosted.type,
                    externalInstanceId: hosted.externalInstanceId,
                    parameterIds: ['mix'],
                },
            ],
        };
        const project = runtimeGraphTopology.createNode(afterPreset);
        expect(project.devices[0]?.parameterIds).toEqual(
            [...declaredIds, 'gateEnabled', 'mic1Enabled'].sort((left, right) => left.localeCompare(right))
        );
        expect(runtimeGraphTopology.matchesNode(afterPreset, project)).toBe(true);
        expect(runtimeGraphTopology.matchesNode(beforePreset, project)).toBe(false);
        expect(runtimeGraphTopology.createWebAudioNode(beforePreset)).toEqual(expected);
        expect(runtimeGraphTopology.createWebAudioNode(afterPreset)).toEqual(expected);

        mocks.getAllTracks.mockReturnValue([afterPreset]);
        expect(runtimeGraphTopology.matchesCurrentProject([expected])).toBe(true);
        expect(runtimeGraphTopology.matchesCurrentProject([project])).toBe(false);
        expect(
            runtimeGraphTopology.matchesCurrentProject([{ ...expected, devices: [...expected.devices].reverse() }])
        ).toBe(false);
    });

    it('requires all and only declared Grinder controls even when the project omits stored defaults', () => {
        const track = TrackDummy.create({
            devices: [
                {
                    id: 'grinder-1',
                    type: 'grinder',
                    name: 'Grinder',
                    bypassed: false,
                    parameterValues: { gain: 3, gateEnabled: 0, mic1Enabled: 1 },
                },
            ],
        });
        mocks.getAllTracks.mockReturnValue([track]);
        const declaredIds = GRINDER_DESCRIPTOR.parameters
            .map(({ id }) => id)
            .sort((left, right) => left.localeCompare(right));
        const expectedNode = (parameterIds: readonly string[]): RuntimeGraphTopologyNode => ({
            id: track.id,
            kind: track.kind,
            devices: [{ id: 'grinder-1', type: 'grinder', parameterIds }],
        });

        expect(runtimeGraphTopology.matchesCurrentProject([expectedNode(declaredIds)])).toBe(true);
        expect(
            runtimeGraphTopology.matchesCurrentProject([expectedNode(declaredIds.filter((id) => id !== 'outputGain'))])
        ).toBe(false);
        const withPatchField = [...declaredIds, 'gateEnabled'].sort((left, right) => left.localeCompare(right));
        expect(runtimeGraphTopology.matchesCurrentProject([expectedNode(withPatchField)])).toBe(false);
    });

    it('keeps Fermenter physical controls stable across sparse preset writes while retaining project identity', () => {
        const fermenter = { id: 'fermenter-1', type: 'fermenter', name: 'Fermenter', bypassed: false };
        const effect = {
            id: 'effect-1',
            type: 'external-plugin',
            name: 'Hosted effect',
            bypassed: false,
            externalInstanceId: 'instance-1',
            parameterValues: { mix: 0.5 },
        };
        const before = TrackDummy.create({ kind: 'midi', devices: [{ ...fermenter, parameterValues: {} }, effect] });
        const after = TrackDummy.create({
            id: before.id,
            kind: 'midi',
            devices: [{ ...fermenter, parameterValues: { ampAttack: 0.003, ampRelease: 0.2 } }, effect],
        });
        const declaredIds = FERMENTER_DESCRIPTOR.parameters.map(({ id }) => id).sort((a, b) => a.localeCompare(b));
        expect(new Set(declaredIds).size).toBe(declaredIds.length);
        expect(declaredIds.length).toBeLessThanOrEqual(128);
        const physical = runtimeGraphTopology.createWebAudioNode(before);
        expect(physical.devices).toEqual([
            { id: fermenter.id, type: fermenter.type, parameterIds: declaredIds },
            { id: effect.id, type: effect.type, externalInstanceId: 'instance-1', parameterIds: ['mix'] },
        ]);
        expect(runtimeGraphTopology.createWebAudioNode(after)).toEqual(physical);
        const project = runtimeGraphTopology.createNode(after);
        expect(project.devices[0]?.parameterIds).toEqual(['ampAttack', 'ampRelease']);
        expect(runtimeGraphTopology.matchesNode(after, project)).toBe(true);
        expect(runtimeGraphTopology.matchesNode(before, project)).toBe(false);
        mocks.getAllTracks.mockReturnValue([after]);
        expect(runtimeGraphTopology.matchesCurrentProject([physical])).toBe(true);
        expect(
            runtimeGraphTopology.matchesCurrentProject([{ ...physical, devices: [...physical.devices].reverse() }])
        ).toBe(false);
        expect(
            runtimeGraphTopology.matchesCurrentProject([
                {
                    ...physical,
                    devices: [{ ...physical.devices[0]!, parameterIds: declaredIds.slice(1) }, physical.devices[1]!],
                },
            ])
        ).toBe(false);
        expect(
            runtimeGraphTopology.matchesCurrentProject([
                {
                    ...physical,
                    devices: [physical.devices[0]!, { ...physical.devices[1]!, externalInstanceId: 'foreign' }],
                },
            ])
        ).toBe(false);
    });

    it('does not hide unknown device types from Web Audio construction', () => {
        const track = TrackDummy.create({
            devices: [
                { id: 'unknown', name: 'Unknown', type: 'unknown-unbuildable', bypassed: false, parameterValues: {} },
            ],
        });
        expect(runtimeGraphTopology.createWebAudioNode(track).devices).toEqual([
            { id: 'unknown', type: 'unknown-unbuildable', parameterIds: [] },
        ]);
    });

    function expectDeclaredControlsAcrossSparseStates(
        deviceType: string,
        descriptorId: string,
        partialParams: Readonly<Record<string, number>>,
        sparseKey: string
    ): { declaredIds: string[]; webNode: RuntimeGraphTopologyNode } {
        const declaredIds = declaredControlIds(descriptorId);
        const sparseValues: Record<string, number> = { ...partialParams, [sparseKey]: 1 };
        const emptyTrack = TrackDummy.create({
            devices: [{ id: 'dev-1', name: deviceType, type: deviceType, bypassed: false, parameterValues: {} }],
        });
        const partialTrack = TrackDummy.create({
            devices: [
                {
                    id: 'dev-1',
                    name: deviceType,
                    type: deviceType,
                    bypassed: false,
                    parameterValues: Object.fromEntries(Object.entries(partialParams)),
                },
            ],
        });
        const sparseTrack = TrackDummy.create({
            devices: [
                {
                    id: 'dev-1',
                    name: deviceType,
                    type: deviceType,
                    bypassed: false,
                    parameterValues: sparseValues,
                },
            ],
        });

        const expectedWebDevice = [{ id: 'dev-1', type: deviceType, parameterIds: declaredIds }];
        expect(runtimeGraphTopology.createWebAudioNode(emptyTrack).devices).toEqual(expectedWebDevice);
        expect(runtimeGraphTopology.createWebAudioNode(partialTrack).devices).toEqual(expectedWebDevice);
        expect(runtimeGraphTopology.createWebAudioNode(sparseTrack).devices).toEqual(expectedWebDevice);
        expect(runtimeGraphTopology.createNode(sparseTrack).devices[0]?.parameterIds).toEqual(
            Object.keys(sparseValues).sort((left, right) => left.localeCompare(right))
        );

        mocks.getAllTracks.mockReturnValue([sparseTrack]);
        const webNode = runtimeGraphTopology.createWebAudioNode(sparseTrack);
        const projectNode = runtimeGraphTopology.createNode(sparseTrack);
        expect(runtimeGraphTopology.matchesCurrentProject([webNode])).toBe(true);
        expect(runtimeGraphTopology.matchesCurrentProject([projectNode])).toBe(false);
        expect(
            runtimeGraphTopology.matchesCurrentProject([
                {
                    ...webNode,
                    devices: [
                        {
                            ...webNode.devices[0]!,
                            parameterIds: [...declaredIds, 'unexpected-control'].sort((left, right) =>
                                left.localeCompare(right)
                            ),
                        },
                    ],
                },
            ])
        ).toBe(false);

        return { declaredIds, webNode };
    }

    it.each([
        ['gluten', 'gluten', { threshold: -24 }, 'bypass'],
        ['levain', 'levain', { masterGain: 1.1 }, 'expression'],
        ['grand-boule', 'grand-boule', { lidPosition: 0.5 }, 'temperament'],
        ['toaster', 'toaster', { masterGain: 1.2 }, 'reverbDecay'],
        ['builtin-eq', 'builtin-eq', { 'eq-low-gain': 3 }, 'eq-bypass'],
        ['builtin-crumbs', 'builtin-crumbs', { tune: -5 }, 'samplePath'],
        ['transient-shaper', 'transient-shaper', { attackGain: 1.4 }, 'transientTrim'],
        ['dutch-oven', 'dutch-oven', { fdn_damping_version: 2, mix: 0.4 }, 'presetMode'],
        ['faust-gain-utility', 'faust-gain-utility', { gain: -3 }, 'customFlag'],
    ] as const)(
        'projects declared controls for parameterized %s while keeping sparse project identity',
        (deviceType, descriptorId, partialParams, sparseKey) => {
            const { declaredIds, webNode } = expectDeclaredControlsAcrossSparseStates(
                deviceType,
                descriptorId,
                partialParams,
                sparseKey
            );

            expect(declaredIds.length).toBeGreaterThan(0);
            expect(
                runtimeGraphTopology.matchesCurrentProject([
                    {
                        ...webNode,
                        devices: [{ ...webNode.devices[0]!, parameterIds: declaredIds.slice(1) }],
                    },
                ])
            ).toBe(false);
        }
    );

    it.each([
        ['knead', 'knead', {}, 'retuneSpeed'],
        ['Knead', 'knead', {}, 'retuneSpeed'],
    ] as const)(
        'projects empty declared controls for %s while keeping sparse project identity',
        (deviceType, descriptorId, partialParams, sparseKey) => {
            const { declaredIds } = expectDeclaredControlsAcrossSparseStates(
                deviceType,
                descriptorId,
                partialParams,
                sparseKey
            );

            expect(declaredIds).toEqual([]);
        }
    );

    it('keeps external-plugin and unknown devices on sparse parameterValues alongside a built-in device', () => {
        const track = TrackDummy.create({
            devices: [
                {
                    id: 'eq-1',
                    name: 'EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameterValues: { 'eq-low-gain': 3, 'eq-bypass': 1 },
                },
                {
                    id: 'ext-1',
                    name: 'Hosted',
                    type: 'external-plugin',
                    bypassed: false,
                    externalInstanceId: 'instance-1',
                    parameterValues: { 0: 0.25, 4: 0.8 },
                },
                {
                    id: 'unk-1',
                    name: 'Unknown',
                    type: 'unknown-unbuildable',
                    bypassed: false,
                    parameterValues: { customA: 1, customB: 2 },
                },
            ],
        });

        const webNode = runtimeGraphTopology.createWebAudioNode(track);
        expect(webNode.devices).toEqual([
            { id: 'eq-1', type: 'builtin-eq', parameterIds: declaredControlIds('builtin-eq') },
            {
                id: 'ext-1',
                type: 'external-plugin',
                externalInstanceId: 'instance-1',
                parameterIds: ['0', '4'],
            },
            { id: 'unk-1', type: 'unknown-unbuildable', parameterIds: ['customA', 'customB'] },
        ]);

        mocks.getAllTracks.mockReturnValue([track]);
        expect(runtimeGraphTopology.matchesCurrentProject([webNode])).toBe(true);
        expect(
            runtimeGraphTopology.matchesCurrentProject([
                {
                    ...webNode,
                    devices: [
                        webNode.devices[0]!,
                        { ...webNode.devices[1]!, parameterIds: ['0'] },
                        webNode.devices[2]!,
                    ],
                },
            ])
        ).toBe(false);
    });
});
