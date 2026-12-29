import { describe, expect, it } from 'vitest';

import { quantiseDeviceParameterValue } from '../../DeviceParameterLaw';
import { FAUST_INSTRUMENT_DESCRIPTORS } from '../FaustInstrumentDescriptors';

describe('FM Synth routing choices', () => {
    it('declares each DSP routing in wire order', () => {
        const synth = FAUST_INSTRUMENT_DESCRIPTORS.find((device) => device.id === 'faust-fm-synth');
        const algorithm = synth?.parameters.find((parameter) => parameter.id === 'algorithm');

        expect(algorithm).toMatchObject({
            type: 'choice',
            minValue: 0,
            maxValue: 3,
            defaultValue: 0,
            automatable: true,
            choices: [
                'Cascade (4→3→2→1)',
                'Parallel modulators (4+3→2→1)',
                'Split modulation (4→3, 3+2→1)',
                'Parallel carriers (4→3, 2→1)',
            ],
        });
    });

    it('resolves legacy fractional values to the routing selected by Faust', () => {
        for (const [value, expected] of [
            [0.25, 0],
            [0.75, 0],
            [1.75, 1],
            [2.75, 2],
            [3, 3],
        ] as const) {
            expect(quantiseDeviceParameterValue({ deviceType: 'faust-fm-synth', paramId: 'algorithm', value })).toBe(
                expected
            );
        }
    });

    it('keeps nearest rounding for ordinary choices', () => {
        expect(
            quantiseDeviceParameterValue({ deviceType: 'builtin-tremolo', paramId: 'trem-shape', value: 0.75 })
        ).toBe(1);
    });

    it('preserves the stored integer routing indices at the delivery boundary', () => {
        for (const value of [0, 1, 2, 3]) {
            expect(quantiseDeviceParameterValue({ deviceType: 'faust-fm-synth', paramId: 'algorithm', value })).toBe(
                value
            );
        }
    });
});
