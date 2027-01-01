import { beforeEach, describe, expect, it } from 'vitest';

import { trackStore, type Device } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { DEFAULT_PATCH } from '../../models/FermenterPatch';
import { cloneFermenterPatch, toFermenterDeviceState } from '../../models/FermenterPatchState';
import { fermenterStore } from '../../stores/fermenterStore';
import { hydrateFermenterFromProject } from '../hydrateFermenterFromProject';
import { readFermenterAutomationParameterValues } from '../readFermenterAutomationParameterValues';
import { readFermenterEngineParameterValues } from '../readFermenterEngineParameterValues';

function defaultValues(): Record<string, number> {
    const values: Record<string, number> = {};
    for (const [key, value] of Object.entries(DEFAULT_PATCH)) {
        if (key !== 'version' && typeof value === 'number') {
            values[key] = value;
        }
    }
    for (const [index, value] of DEFAULT_PATCH.macros.entries()) {
        values[`macro${index}`] = value;
    }
    return values;
}

type TrackDeviceSeed = Pick<Device, 'parameterValues' | 'deviceState'>;

function trackWithDevice(device: TrackDeviceSeed): ReturnType<typeof createTrack> {
    return {
        ...createTrack({ id: 'track-1', name: 'Synth', kind: 'midi' }),
        devices: [
            {
                id: 'fermenter-1',
                name: 'Fermenter',
                type: 'fermenter',
                bypassed: false,
                ...device,
            },
        ],
    };
}

describe('readFermenterEngineParameterValues', () => {
    beforeEach(() => {
        fermenterStore.set({});
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    });

    it('reads every panel default for a project record without stored values', () => {
        const values = readFermenterEngineParameterValues({ parameterValues: {} });

        expect(values).toEqual(defaultValues());
        expect(values).toMatchObject({
            eqLowFreq: 100,
            eqHighFreq: 8000,
            delayTime: 375,
            delayFeedback: 0.35,
            chorusRate: 1.2,
            chorusDepth: 0.4,
            phaserRate: 0.5,
            compThreshold: -20,
            unisonDetune: 15,
            unisonSpread: 0.7,
            ksBrightness: 0.7,
            fmRatio1: 1,
            fmRatio2: 2,
            fmRatio3: 3,
            fmRatio4: 4,
            fmLevel1: 1,
            fmLevel2: 0.8,
            fmLevel3: 0.5,
            fmLevel4: 0.3,
        });
        expect(values).not.toHaveProperty('version');
        expect(values).not.toHaveProperty('name');
        expect(values).not.toHaveProperty('macros');
        expect(values).not.toHaveProperty('macroMappings');
    });

    it('reads the panel defaults for a legacy record without parameterValues', () => {
        expect(readFermenterEngineParameterValues({})).toEqual(defaultValues());
    });

    it('keeps explicit stored values over the panel defaults', () => {
        const values = readFermenterEngineParameterValues({
            parameterValues: { eqLowFreq: 240, oscEngine: 3, macro2: 0.9 },
        });

        expect(values).toMatchObject({
            eqLowFreq: 240,
            oscEngine: 3,
            macro2: 0.9,
            eqHighFreq: 8000,
            macro0: 0.5,
        });
    });

    it('reads a valid whole snapshot and overlays stored parameter values', () => {
        const committed = cloneFermenterPatch({
            ...DEFAULT_PATCH,
            eqHighFreq: 6500,
            filterCutoff: 1200,
            macros: [0.11, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77, 0.88],
        });

        const values = readFermenterEngineParameterValues({
            parameterValues: { eqLowFreq: 240, filterCutoff: 2200, macro0: 0.99 },
            deviceState: toFermenterDeviceState(committed),
        });

        expect(values).toMatchObject({
            eqHighFreq: 6500,
            eqLowFreq: 240,
            filterCutoff: 2200,
            macro0: committed.macros[0],
            macro7: committed.macros[7],
        });
    });

    it.each([
        ['absent', undefined],
        ['null', null],
        ['versioned wrongly', { version: 99, data: { patch: {} } }],
        ['structurally invalid', { version: 1, data: { patch: { version: 1, name: 'Init' } } }],
    ])('falls back to the panel patch when the snapshot is %s', (_label, deviceState) => {
        const values = readFermenterEngineParameterValues({
            parameterValues: { filterCutoff: 800 },
            deviceState,
        });

        expect(values).toEqual({ ...defaultValues(), filterCutoff: 800 });
    });

    it.each([
        ['a legacy sparse record', { parameterValues: { filterCutoff: 640, eqLowFreq: 240, macro2: 0.7 } }],
        [
            'a whole snapshot with a stored override',
            {
                parameterValues: { filterCutoff: 640 },
                deviceState: toFermenterDeviceState(
                    cloneFermenterPatch({
                        ...DEFAULT_PATCH,
                        filterCutoff: 1200,
                        eqHighFreq: 6500,
                        macros: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8],
                    })
                ),
            },
        ],
    ])('matches the fresh panel hydration for %s', (_label, device) => {
        trackStore.set({
            tracks: [trackWithDevice(device)],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });

        const hydrated = hydrateFermenterFromProject('fermenter-1');
        if (hydrated === null) {
            throw new Error('Expected the panel to hydrate the Fermenter device');
        }
        const panelValues: Record<string, number> = {};
        for (const [key, value] of Object.entries(hydrated)) {
            if (key !== 'version' && typeof value === 'number') {
                panelValues[key] = value;
            }
        }
        for (const [index, value] of hydrated.macros.entries()) {
            panelValues[`macro${index}`] = value;
        }

        expect(readFermenterEngineParameterValues(device)).toEqual(panelValues);
    });
});

describe('readFermenterAutomationParameterValues', () => {
    it('reads sparse defaults and stored overrides without changing project truth', () => {
        const parameterValues = { filterCutoff: 640 };
        expect(readFermenterAutomationParameterValues({ parameterValues })).toMatchObject({
            eqLowFreq: 100,
            filterCutoff: 640,
        });
        expect(parameterValues).toEqual({ filterCutoff: 640 });
    });

    it('uses the whole snapshot before overlaying stored values', () => {
        const patch = cloneFermenterPatch({ ...DEFAULT_PATCH, eqLowFreq: 280, eqHighFreq: 6500 });
        expect(
            readFermenterAutomationParameterValues({
                parameterValues: { eqHighFreq: 7200 },
                deviceState: toFermenterDeviceState(patch),
            })
        ).toMatchObject({ eqLowFreq: 280, eqHighFreq: 7200 });
    });

    it.each([null, { version: 99, data: {} }, { version: 1, data: { patch: {} } }])(
        'refuses an unrecognized snapshot',
        (deviceState) => {
            expect(readFermenterAutomationParameterValues({ parameterValues: {}, deviceState })).toBeNull();
        }
    );
});
