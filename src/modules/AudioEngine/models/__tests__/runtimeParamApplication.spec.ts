import { describe, expect, it } from 'vitest';

import { applyBacteriaParam } from '../BacteriaRuntimeControl';
import { applyCrustParam } from '../CrustRuntimeControl';
import { applyGlutenParam } from '../GlutenRuntimeControl';
import { applyGrinderParam } from '../GrinderRuntimeControl';
import { applyProofChamberParam } from '../OfflineParamReplay';
import { type ParamEngine } from '../ParamEngine';

type SetParamCall = { name: string; value: number };

function recordingEngine(): { engine: ParamEngine; calls: SetParamCall[] } {
    const calls: SetParamCall[] = [];
    return {
        engine: {
            set_param(name, value) {
                calls.push({ name, value });
            },
        },
        calls,
    };
}

type Row = {
    device: string;
    apply: (engine: ParamEngine, parameterId: string, value: number) => void;
    parameterId: string;
    dspName: string;
};

/** A runtime parameter id and the name its engine receives it under; Crust and Gluten rename theirs. */
const ROWS: readonly Row[] = [
    { device: 'Bacteria', apply: applyBacteriaParam, parameterId: 'mix', dspName: 'mix' },
    { device: 'Crust', apply: applyCrustParam, parameterId: 'attackAuto', dspName: 'attack_auto' },
    { device: 'Gluten', apply: applyGlutenParam, parameterId: 'scHpfFreq', dspName: 'sc_hpf_freq' },
    { device: 'Grinder', apply: applyGrinderParam, parameterId: 'sagAmount', dspName: 'sagAmount' },
    { device: 'Proof Chamber', apply: applyProofChamberParam, parameterId: 'decay', dspName: 'decay' },
];

describe.each(ROWS)('$device parameter write', ({ apply, parameterId, dspName }) => {
    it('hands the engine the DSP name and the finite value exactly once', () => {
        const { engine, calls } = recordingEngine();

        apply(engine, parameterId, 0.25);

        expect(calls).toEqual([{ name: dspName, value: 0.25 }]);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'never writes the non-finite value %s',
        (value) => {
            const { engine, calls } = recordingEngine();

            apply(engine, parameterId, value);

            expect(calls).toEqual([]);
        }
    );
});
