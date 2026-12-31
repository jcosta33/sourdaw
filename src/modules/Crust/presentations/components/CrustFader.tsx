import { type ReactElement } from 'react';

import { Slider } from '#/components/ui/slider';
import { cn } from '#/utils/Styles/cn';

import { useCrustFaderGesture } from '../hooks/useCrustFaderGesture';

import { type CrustKnobGestures, type CrustSetParam } from './CrustKnob';

/** A horizontal level of the limiter, on the shared slider. */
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
        // The groove stays unfilled: the cap alone stands for the level.
        <div className={cn('[--part-color:transparent]', className)} {...surface}>
            <Slider
                aria-label={name}
                aria-valuetext={valueText}
                value={[value]}
                min={min}
                max={max}
                step={0.1}
                // The travel is inset by the thumb at both ends, on screen and under the pointer alike.
                thumbAlignment="edge"
                className="h-7"
                {...slider}
            />
        </div>
    );
};
