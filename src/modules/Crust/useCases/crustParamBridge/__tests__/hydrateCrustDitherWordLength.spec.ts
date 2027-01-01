import { beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';

import { type CrustDither, effectiveCrustOutputBitDepth, impliedCrustDitherBitDepth } from '../../../models/CrustPatch';
import { crustStore, getCrustState } from '../../../stores/crustStore';
import { DITHER_INDEX } from '../helpers';
import { hydrateCrustPatchFromProject } from '../hydrateCrustPatchFromProject';

function setProjectDevices(devices: Array<{ id: string; parameterValues: Record<string, number> }>): void {
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'track-1',
                    name: 'Master',
                    kind: 'audio',
                    devices: devices.map(({ id, parameterValues }) => ({
                        id,
                        name: 'Crust',
                        type: 'crust',
                        bypassed: false,
                        parameterValues,
                    })),
                },
            ],
            selectedTrackId: null,
        }).tracks,
    });
}

describe('hydrateCrustPatchFromProject dither word length', () => {
    beforeEach(() => {
        crustStore.set({});
    });

    it('hydrates conflicting dither/outputBitDepth pairs without mutating stored outputBitDepth', () => {
        setProjectDevices([
            { id: 'tpdf24-conflict', parameterValues: { dither: DITHER_INDEX.tpdf24, outputBitDepth: 16 } },
            { id: 'tpdf16-conflict', parameterValues: { dither: DITHER_INDEX.tpdf16, outputBitDepth: 32 } },
        ]);

        hydrateCrustPatchFromProject('tpdf24-conflict');
        hydrateCrustPatchFromProject('tpdf16-conflict');

        const patch24 = getCrustState('tpdf24-conflict').patch;
        expect(patch24).toMatchObject({ dither: 'tpdf24', outputBitDepth: 16 });
        expect(effectiveCrustOutputBitDepth(patch24.dither, patch24.outputBitDepth)).toBe(24);
        expect(effectiveCrustOutputBitDepth('powr2', patch24.outputBitDepth)).toBe(16);

        const patch16 = getCrustState('tpdf16-conflict').patch;
        expect(patch16).toMatchObject({ dither: 'tpdf16', outputBitDepth: 32 });
        expect(effectiveCrustOutputBitDepth(patch16.dither, patch16.outputBitDepth)).toBe(16);
        expect(effectiveCrustOutputBitDepth('powr2', patch16.outputBitDepth)).toBe(32);
    });

    it('covers every DITHER_INDEX mode in impliedCrustDitherBitDepth', () => {
        const expected: Record<CrustDither, 16 | 24 | null> = {
            off: null,
            tpdf16: 16,
            tpdf24: 24,
            powr1: null,
            powr2: null,
            powr3: null,
        };
        const modes = Object.keys(DITHER_INDEX) as CrustDither[];
        expect(modes.sort()).toEqual(Object.keys(expected).sort());
        for (const mode of modes) {
            expect(impliedCrustDitherBitDepth(mode)).toBe(expected[mode]);
        }
    });
});
