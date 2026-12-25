/**
 * The Effects tab's chain: one key for each effect in the order the engine runs them, with what it is doing.
 */
import { type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import {
    FERMENTER_EFFECT_NAMES,
    FERMENTER_EFFECTS,
    fermenterEffectState,
    type FermenterEffect,
    type FermenterEffectValues,
} from '../../models/FermenterEffectChain';

type EffectChainProps = {
    chosen: FermenterEffect;
    values: FermenterEffectValues;
    onChoose: (effect: FermenterEffect) => void;
};

export const EffectChain = ({ chosen, values, onChoose }: EffectChainProps): ReactElement => (
    <DawKeySlot size="panel" columns={{ most: 9, minWidth: 68 }} role="group" aria-label="Effect chain">
        {FERMENTER_EFFECTS.map((effect) => {
            const name = FERMENTER_EFFECT_NAMES[effect];
            const state = fermenterEffectState(effect, values);

            return (
                <Button
                    key={effect}
                    type="button"
                    variant="segment"
                    size="panel-segment"
                    className="h-10 flex-col gap-0 px-1"
                    aria-label={`${name}, ${state.label}`}
                    aria-pressed={chosen === effect}
                    onClick={() => onChoose(effect)}
                >
                    <span className="text-[11px] leading-[14px] whitespace-nowrap">{name}</span>
                    <span
                        data-effect-state
                        className={cn(
                            'font-mono text-[11px] leading-[13px] tabular-nums',
                            state.on ? 'text-text-primary' : 'text-text-tertiary'
                        )}
                    >
                        {state.label}
                    </span>
                </Button>
            );
        })}
    </DawKeySlot>
);
