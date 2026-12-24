import { type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

import { RotaryKnob, type RotaryKnobComponent, type RotaryKnobProps } from './RotaryKnob';

type DeviceKnobProps = ClosedProps<
    Omit<RotaryKnobProps, 'size' | 'label' | 'aria-label' | 'aria-valuetext' | 'className'>
> & {
    size: 'panel-xs' | 'panel-sm' | 'panel' | 'panel-lg';
    /** Shown under the knob, and the knob's accessible name. */
    name: string;
    /** The value with its unit, shown under the name and said by the knob. */
    valueText: string;
    /** Draws the knob. A caller passes one that adds behaviour, such as MIDI learn. */
    rotaryKnob?: RotaryKnobComponent;
};

const LINE_CLASS_NAME = 'whitespace-nowrap text-[11px] leading-[13px]';

/**
 * A device panel's knob with its name and value under it. The knob says both to a screen reader, so the
 * printed copies are hidden from it.
 */
export const DeviceKnob = ({
    name,
    valueText,
    rotaryKnob: Knob = RotaryKnob,
    ...knobProps
}: DeviceKnobProps): ReactElement => {
    // The knob dims itself, so only the text takes the same dimming here.
    const dimmed = knobProps.disabled && 'opacity-45';

    return (
        <div data-slot="device-knob" className="flex flex-col items-center">
            <Knob {...knobProps} aria-label={name} aria-valuetext={valueText} />
            <span aria-hidden="true" className={cn('mt-[7px] text-text-tertiary', LINE_CLASS_NAME, dimmed)}>
                {name}
            </span>
            <span
                aria-hidden="true"
                className={cn('mt-0.5 font-mono tabular-nums text-text-primary', LINE_CLASS_NAME, dimmed)}
            >
                {valueText}
            </span>
        </div>
    );
};
