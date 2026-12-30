import { describe, expect, it } from 'vitest';

import { getPluginById } from '#/modules/Arrangement/useCases';

import { DEFAULT_BAND } from '../../../models/BacteriaPatch';
import { type BacteriaBandSwitchKey } from '../../../useCases/bacteriaParamBridge/chooseBacteriaValueWithAudio';
import { encodePatchValue } from '../../../useCases/bacteriaParamBridge/helpers';
import { BACTERIA_BAND_KNOBS } from '../bacteriaBandKnobs';

const SWITCHES = {
    distortionEnabled: DEFAULT_BAND.distortionEnabled,
    filterEnabled: DEFAULT_BAND.filterEnabled,
    chorusEnabled: DEFAULT_BAND.chorusEnabled,
    phaserEnabled: DEFAULT_BAND.phaserEnabled,
    granularEnabled: DEFAULT_BAND.granularEnabled,
    spectralEnabled: DEFAULT_BAND.spectralEnabled,
    freqShiftEnabled: DEFAULT_BAND.freqShiftEnabled,
    lofiEnabled: DEFAULT_BAND.lofiEnabled,
    convolutionEnabled: DEFAULT_BAND.convolutionEnabled,
    grainFreeze: DEFAULT_BAND.grainFreeze,
    spectralFreeze: DEFAULT_BAND.spectralFreeze,
} satisfies Record<BacteriaBandSwitchKey, boolean>;

const TYPES = {
    distortionMode: DEFAULT_BAND.distortionMode,
    filterMode: DEFAULT_BAND.filterMode,
    convolutionIr: DEFAULT_BAND.convolutionIr,
};

describe('Bacteria band defaults', () => {
    it('records, for every value the panel writes to each band, what that band starts with', () => {
        const written: [string, unknown][] = [
            ...Object.entries(BACTERIA_BAND_KNOBS).map(([key, knob]): [string, unknown] => [key, knob.defaultValue]),
            ...Object.entries(SWITCHES),
            ...Object.entries(TYPES),
        ];
        const expected: Record<string, number | null> = { bypass: 0 };
        for (let band = 0; band < 6; band++) {
            for (const [key, value] of written) {
                expected[`band${band}_${key}`] = encodePatchValue(key, value);
            }
        }

        expect(getPluginById('bacteria')?.undeclaredParameterDefaults).toEqual(expected);
    });
});
