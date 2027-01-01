import { beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';

import { DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustStore, getCrustState, setCrustParam } from '../../../stores/crustStore';
import { hydrateCrustPatchFromProject } from '../hydrateCrustPatchFromProject';

function projectDevices(
    states: Array<{
        id: string;
        parameterValues?: Record<string, number>;
        deviceState?: { version: number; data: Record<string, string | number | boolean | null> };
    }>
) {
    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Master',
                kind: 'audio',
                devices: states.map(({ id, parameterValues = {}, deviceState }) => ({
                    id,
                    name: 'Crust',
                    type: 'crust',
                    bypassed: false,
                    parameterValues,
                    deviceState,
                })),
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

const DIRECT_NUMERIC_FIELDS = [
    'gain',
    'ceiling',
    'lookahead',
    'attack',
    'release',
    'channelLinkTransient',
    'channelLinkRelease',
    'satDrive',
    'satMix',
    'scHpfFreq',
] as const;

type DirectNumericField = (typeof DIRECT_NUMERIC_FIELDS)[number];

function declaredCrustParameter(field: DirectNumericField) {
    const descriptor = getPluginById('crust');
    if (!descriptor) {
        throw new Error('The crust descriptor is missing');
    }
    const parameter = descriptor.parameters.find((candidate) => candidate.id === field);
    if (!parameter) {
        throw new Error(`The crust descriptor does not declare ${field}`);
    }
    return parameter;
}

function storedOutsideRange(side: 'above' | 'below'): Record<string, number> {
    const parameterValues: Record<string, number> = {};
    for (const field of DIRECT_NUMERIC_FIELDS) {
        const parameter = declaredCrustParameter(field);
        const offset = parameter.type === 'float' ? 0.1 : 1;
        parameterValues[field] = side === 'above' ? parameter.maxValue + offset : parameter.minValue - offset;
    }
    return parameterValues;
}

function storedInsideRange(): Record<string, number> {
    const parameterValues: Record<string, number> = {};
    for (const field of DIRECT_NUMERIC_FIELDS) {
        const parameter = declaredCrustParameter(field);
        parameterValues[field] = parameter.type === 'float' ? parameter.minValue + 0.375 : parameter.minValue + 1;
    }
    return parameterValues;
}

function hydratedPatch(deviceId: string, parameterValues: Record<string, number>) {
    crustStore.set({});
    trackStore.set({
        ...defaultTrackState,
        tracks: projectDevices([{ id: deviceId, parameterValues }]),
    });
    hydrateCrustPatchFromProject(deviceId);
    return getCrustState(deviceId).patch;
}

describe('hydrateCrustPatchFromProject disclosure', () => {
    beforeEach(() => {
        crustStore.set({});
        trackStore.set({
            ...defaultTrackState,
            tracks: projectDevices([
                { id: 'a', deviceState: { version: 1, data: { disclosureTier: 'lab' } } },
                { id: 'b', deviceState: { version: 1, data: { disclosureTier: 'shape' } } },
            ]),
        });
    });

    it('restores distinct persisted tiers for two addressed devices after session state is lost', () => {
        hydrateCrustPatchFromProject('a');
        hydrateCrustPatchFromProject('b');
        expect(getCrustState('a').patch.uiLevel).toBe(5);
        expect(getCrustState('b').patch.uiLevel).toBe(2);
    });
    it('restores absent numeric, switch and choice defaults', () => {
        setCrustParam('a', 'gain', 9);
        setCrustParam('a', 'oversampling', 16);
        setCrustParam('a', 'outputBitDepth', 16);
        setCrustParam('a', 'algorithm', 'wall');
        setCrustParam('a', 'truePeak', false);
        setCrustParam('a', 'dither', 'powr2');
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch).toMatchObject({
            gain: DEFAULT_CRUST_PATCH.gain,
            oversampling: DEFAULT_CRUST_PATCH.oversampling,
            outputBitDepth: DEFAULT_CRUST_PATCH.outputBitDepth,
            algorithm: DEFAULT_CRUST_PATCH.algorithm,
            truePeak: DEFAULT_CRUST_PATCH.truePeak,
            dither: DEFAULT_CRUST_PATCH.dither,
        });
    });

    it('preserves an explicitly owned sparse preview while hydrating other defaults', () => {
        setCrustParam('a', 'ceiling', -9);
        hydrateCrustPatchFromProject('a', new Map([['gain', 6]]));
        expect(getCrustState('a').patch.gain).toBe(6);
        expect(getCrustState('a').patch.ceiling).toBe(DEFAULT_CRUST_PATCH.ceiling);
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch.gain).toBe(DEFAULT_CRUST_PATCH.gain);
    });

    it('does not reinterpret invalid present numeric values as absent defaults', () => {
        const current = trackStore.value;
        if (!current) {
            throw new Error('Missing track state');
        }
        trackStore.set({
            ...current,
            tracks: current.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) => ({
                    ...device,
                    parameterValues: {
                        gain: Number.NaN,
                        oversampling: 3,
                        outputBitDepth: 17,
                    },
                })),
            })),
        });
        setCrustParam('a', 'gain', 9);
        setCrustParam('a', 'oversampling', 16);
        setCrustParam('a', 'outputBitDepth', 16);
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch).toMatchObject({ gain: 9, oversampling: 2, outputBitDepth: 16 });
    });

    it.each([
        [3, 2],
        [30, 16],
        [0, 1],
    ])('shows a stored oversampling of %i as the %i× the engine plays', (stored, heard) => {
        const current = trackStore.value;
        if (!current) {
            throw new Error('Missing track state');
        }
        trackStore.set({
            ...current,
            tracks: current.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) => ({ ...device, parameterValues: { oversampling: stored } })),
            })),
        });
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch.oversampling).toBe(heard);
    });

    it('restores valid persisted presetName and streamingPreset from version 1 deviceState', () => {
        trackStore.set({
            ...defaultTrackState,
            tracks: projectDevices([
                {
                    id: 'a',
                    deviceState: {
                        version: 1,
                        data: { disclosureTier: 'build', presetName: 'Loud Club', streamingPreset: 'ebu_r128' },
                    },
                },
            ]),
        });
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch).toMatchObject({
            name: 'Loud Club',
            streamingPreset: 'ebu_r128',
            uiLevel: 3,
        });
    });

    it('falls back to Init and spotify for unknown deviceState version 99', () => {
        setCrustParam('a', 'name', 'Loud Club');
        setCrustParam('a', 'streamingPreset', 'amazon');
        trackStore.set({
            ...defaultTrackState,
            tracks: projectDevices([
                {
                    id: 'a',
                    deviceState: {
                        version: 99,
                        data: { presetName: 'Future Preset', streamingPreset: 'ebu_r128' },
                    },
                },
            ]),
        });
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch).toMatchObject({
            name: DEFAULT_CRUST_PATCH.name,
            streamingPreset: DEFAULT_CRUST_PATCH.streamingPreset,
            uiLevel: 1,
        });
    });

    it('ignores blank presetName and invalid streamingPreset strings', () => {
        trackStore.set({
            ...defaultTrackState,
            tracks: projectDevices([
                {
                    id: 'a',
                    deviceState: {
                        version: 1,
                        data: { disclosureTier: 'shape', presetName: '   ', streamingPreset: 'bogus' },
                    },
                },
            ]),
        });
        hydrateCrustPatchFromProject('a');
        expect(getCrustState('a').patch).toMatchObject({
            name: DEFAULT_CRUST_PATCH.name,
            streamingPreset: DEFAULT_CRUST_PATCH.streamingPreset,
            uiLevel: 2,
        });
    });
});

describe('hydrateCrustPatchFromProject stored numeric bounds', () => {
    it('clamps stored values above each declared maximum to the declared maximum', () => {
        const patch = hydratedPatch('above', storedOutsideRange('above'));

        for (const field of DIRECT_NUMERIC_FIELDS) {
            expect(patch[field], `${field} above maximum`).toBe(declaredCrustParameter(field).maxValue);
        }
    });

    it('clamps stored values below each declared minimum to the declared minimum', () => {
        const patch = hydratedPatch('below', storedOutsideRange('below'));

        for (const field of DIRECT_NUMERIC_FIELDS) {
            expect(patch[field], `${field} below minimum`).toBe(declaredCrustParameter(field).minValue);
        }
    });

    it('keeps stored values strictly inside the declared range unchanged, including fractions on float fields', () => {
        const stored = storedInsideRange();
        const patch = hydratedPatch('inside', stored);

        for (const field of DIRECT_NUMERIC_FIELDS) {
            expect(patch[field], field).toBe(stored[field]);
        }
    });
});
