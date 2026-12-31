import { type ReactElement } from 'react';

import { Slider } from '#/components/ui/slider';

import { useCrustFaderGesture } from '../hooks/useCrustFaderGesture';

import { type CrustKnobGestures, type CrustSetParam } from './CrustKnob';

/** A horizontal level of the limiter, on the shared lying fader. */
export const CrustFader = ({
    param,
    name,
    value,
    valueText,
    min,
    max,
    setParam,
    gestures,
    className,
}: {
    param: 'gain' | 'ceiling';
    name: string;
    value: number;
    valueText: string;
    min: number;
    max: number;
    setParam: CrustSetParam;
    gestures: CrustKnobGestures;
    /** Places the fader. */
    className: string;
}): ReactElement => {
    const { slider, surface } = useCrustFaderGesture({ param, value, min, max, step: 0.1, setParam, gestures });

    return (
        <div className={className} {...surface}>
            <Slider
                look="fader"
                aria-label={name}
                aria-valuetext={valueText}
                value={[value]}
                min={min}
                max={max}
                step={0.1}
                {...slider}
            />
        </div>
    );
};
