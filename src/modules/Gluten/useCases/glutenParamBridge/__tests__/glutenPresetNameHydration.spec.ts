import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, type Device, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { getGlutenState, glutenStore, loadGlutenPatch } from '../../../stores/glutenStore';
import { getGlutenFactoryPreset } from '../../getGlutenFactoryPreset';
import { encodeGlutenPresetParameters } from '../encodeGlutenPresetParameters';
import { glutenPreviewLedger } from '../glutenParamPreviewLedger';
import { hydrateGlutenPatchFromProject } from '../hydrateGlutenPatchFromProject';

const livePreviews = vi.hoisted(() => new Set<string>());

vi.mock('../glutenParamPreviewLedger', () => ({
    glutenPreviewLedger: {
        isGlutenParamPreviewLive: (_deviceId: string, paramId: string) => livePreviews.has(paramId),
        reset: () => livePreviews.clear(),
    },
}));

function presetParameters(presetId: string): Record<string, number> {
    const preset = getGlutenFactoryPreset(presetId);
    if (!preset) {
        throw new Error(`Expected Gluten factory preset ${presetId}`);
    }
    const encoded = encodeGlutenPresetParameters(preset.patch);
    if (!encoded) {
        throw new Error(`Expected encodable parameters for ${presetId}`);
    }
    return encoded;
}

function seedGlutenDevice(
    parameterValues: Record<string, number>,
    deviceState?: { version: number; data: { [key: string]: string | number | boolean | null } }
): void {
    const device: Device = {
        id: 'gluten-meta',
        name: 'Gluten',
        type: 'gluten',
        bypassed: false,
        parameterValues,
    };
    if (deviceState !== undefined) {
        device.deviceState = deviceState;
    }
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'track-1',
                    name: 'Bus',
                    kind: 'audio',
                    devices: [device],
                },
            ],
            selectedTrackId: 'track-1',
        }).tracks,
    });
}

describe('hydrateGlutenPatchFromProject preset name metadata', () => {
    beforeEach(() => {
        glutenStore.set({});
        glutenPreviewLedger.reset();
    });

    it('restores the persisted presetName into store patch.name alongside project values', () => {
        const gentle = presetParameters('glue-gentle');
        seedGlutenDevice(gentle, { version: 1, data: { disclosureTier: 'shape', presetName: 'Gentle Glue' } });

        hydrateGlutenPatchFromProject('gluten-meta');

        expect(getGlutenState('gluten-meta').patch.name).toBe('Gentle Glue');
        expect(glutenStore.value?.['gluten-meta']?.patch.name).toBe('Gentle Glue');
        expect(getGlutenState('gluten-meta').patch.threshold).toBe(-12);
        expect(getGlutenState('gluten-meta').patch.ratio).toBe(2);
    });

    it('hydrates legacy Bus Glue values without presetName as Init, never value-guessed as Bus Glue', () => {
        const busGlue = presetParameters('glue-bus');
        loadGlutenPatch('gluten-meta', { ...DEFAULT_PATCH, name: 'Bus Glue' });
        seedGlutenDevice(busGlue, { version: 1, data: { disclosureTier: 'lab' } });

        hydrateGlutenPatchFromProject('gluten-meta');

        expect(getGlutenState('gluten-meta').patch.name).toBe('Init');
        expect(getGlutenState('gluten-meta').patch.threshold).toBe(-18);
        expect(getGlutenState('gluten-meta').patch.ratio).toBe(4);
    });

    it('falls back to Init when presetName is blank, missing chunk, or from an unsupported version', () => {
        const gentle = presetParameters('glue-gentle');

        seedGlutenDevice(gentle, { version: 1, data: { presetName: '   ' } });
        hydrateGlutenPatchFromProject('gluten-meta');
        expect(getGlutenState('gluten-meta').patch.name).toBe('Init');

        seedGlutenDevice(gentle, undefined);
        hydrateGlutenPatchFromProject('gluten-meta');
        expect(getGlutenState('gluten-meta').patch.name).toBe('Init');

        seedGlutenDevice(gentle, { version: 7, data: { presetName: 'Future Name' } });
        hydrateGlutenPatchFromProject('gluten-meta');
        expect(getGlutenState('gluten-meta').patch.name).toBe('Init');
    });

    it('applies every preset field when a live preview would otherwise be preserved', () => {
        seedGlutenDevice(presetParameters('glue-gentle'), {
            version: 1,
            data: { disclosureTier: 'shape', presetName: 'Old Name' },
        });
        livePreviews.add('threshold');

        hydrateGlutenPatchFromProject('gluten-meta', 'Gentle Glue');

        expect(getGlutenState('gluten-meta').patch.name).toBe('Gentle Glue');
        expect(getGlutenState('gluten-meta').patch.threshold).toBe(-12);
        expect(getGlutenState('gluten-meta').patch.ratio).toBe(2);
    });

    it('redrives patch.name from project metadata when peers or undo change only deviceState', () => {
        const busGlue = presetParameters('glue-bus');
        seedGlutenDevice(busGlue, { version: 1, data: { presetName: 'Bus Glue' } });
        hydrateGlutenPatchFromProject('gluten-meta');
        expect(getGlutenState('gluten-meta').patch.name).toBe('Bus Glue');

        const track = trackStore.value?.tracks[0];
        const device = track?.devices[0];
        expect(track).toBeDefined();
        expect(device).toBeDefined();
        if (!track || !device) {
            throw new Error('Expected seeded Gluten track and device');
        }
        const beforeParameterValues = device.parameterValues;
        const currentTrackState = trackStore.value;
        if (!currentTrackState) {
            throw new Error('Expected track store state');
        }
        trackStore.set({
            ...currentTrackState,
            tracks: [
                {
                    ...track,
                    devices: [
                        {
                            ...device,
                            deviceState: { version: 1, data: { disclosureTier: 'shape' } },
                        },
                    ],
                },
            ],
        });

        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toBe(beforeParameterValues);
        hydrateGlutenPatchFromProject('gluten-meta');
        expect(getGlutenState('gluten-meta').patch.name).toBe('Init');
        expect(getGlutenState('gluten-meta').patch.threshold).toBe(-18);
    });
});
