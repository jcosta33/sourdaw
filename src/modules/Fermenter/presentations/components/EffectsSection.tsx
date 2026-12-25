/**
 * The Effects tab: the engine's chain as keys, then the chosen effect's knobs under it. The EQ brings its own
 * curve and readouts.
 */
import { type ReactElement, useState } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { type FermenterEffect, type FermenterEffectValues } from '../../models/FermenterEffectChain';
import { type ReadPatchValue } from '../hooks/readPatchValue';

import { EffectChain } from './EffectChain';
import { EffectDisplay } from './EffectDisplay';
import { EffectKnobs } from './EffectKnobs';
import { isPicturedEffect } from './effectPicture';
import { EqPanel } from './EqPanel';

type EqProps = {
    eqLowFreq?: number;
    eqLowGain?: number;
    eqLowQ?: number;
    eqMidFreq?: number;
    eqMidGain?: number;
    eqMidQ?: number;
    eqHighFreq?: number;
    eqHighGain?: number;
    eqHighQ?: number;
};

type EffectsSectionProps = Omit<FermenterEffectValues, keyof EqProps> &
    EqProps & {
        rotaryKnob?: RotaryKnobComponent;
        onParam: (key: string, value: number) => void;
        readPatchValue: ReadPatchValue;
    };

export const EffectsSection = ({
    rotaryKnob,
    onParam,
    readPatchValue,
    ...props
}: EffectsSectionProps): ReactElement => {
    const [chosen, setChosen] = useState<FermenterEffect>('distortion');
    const values: FermenterEffectValues = {
        ...props,
        eqLowGain: props.eqLowGain ?? 0,
        eqMidGain: props.eqMidGain ?? 0,
        eqHighGain: props.eqHighGain ?? 0,
    };

    return (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
            <EffectChain chosen={chosen} values={values} onChoose={setChosen} />
            {isPicturedEffect(chosen) ? (
                <EffectDisplay
                    key={chosen}
                    effect={chosen}
                    values={values}
                    onParam={onParam}
                    readPatchValue={readPatchValue}
                />
            ) : null}
            {chosen === 'eq' ? (
                <EqPanel
                    lowGain={values.eqLowGain}
                    lowFreq={props.eqLowFreq ?? 100}
                    lowQ={props.eqLowQ ?? 1}
                    midGain={values.eqMidGain}
                    midFreq={props.eqMidFreq ?? 1000}
                    midQ={props.eqMidQ ?? 1}
                    highGain={values.eqHighGain}
                    highFreq={props.eqHighFreq ?? 8000}
                    highQ={props.eqHighQ ?? 1}
                    onParam={onParam}
                />
            ) : (
                <EffectKnobs effect={chosen} rotaryKnob={rotaryKnob} values={values} onParam={onParam} />
            )}
        </div>
    );
};
