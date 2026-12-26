/**
 * The Effects tab: the engine's chain as keys, then the chosen effect's picture and knobs under it.
 */
import { type ReactElement, useState } from 'react';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { type FermenterEffect, type FermenterEffectValues } from '../../models/FermenterEffectChain';
import { type ReadPatchValue } from '../hooks/readPatchValue';

import { EffectChain } from './EffectChain';
import { EffectDisplay } from './EffectDisplay';
import { EffectKnobs } from './EffectKnobs';
import { isPicturedEffect } from './effectPicture';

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
        /** The effect chosen when the tab is drawn. */
        initialEffect?: FermenterEffect;
        readPatchValue: ReadPatchValue;
    };

export const EffectsSection = ({
    rotaryKnob,
    onParam,
    initialEffect = 'distortion',
    readPatchValue,
    ...props
}: EffectsSectionProps): ReactElement => {
    const [chosen, setChosen] = useState<FermenterEffect>(initialEffect);
    const values: FermenterEffectValues = {
        ...props,
        eqLowFreq: props.eqLowFreq ?? 100,
        eqLowGain: props.eqLowGain ?? 0,
        eqLowQ: props.eqLowQ ?? 1,
        eqMidFreq: props.eqMidFreq ?? 1000,
        eqMidGain: props.eqMidGain ?? 0,
        eqMidQ: props.eqMidQ ?? 1,
        eqHighFreq: props.eqHighFreq ?? 8000,
        eqHighGain: props.eqHighGain ?? 0,
        eqHighQ: props.eqHighQ ?? 1,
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
            <EffectKnobs effect={chosen} rotaryKnob={rotaryKnob} values={values} onParam={onParam} />
        </div>
    );
};
