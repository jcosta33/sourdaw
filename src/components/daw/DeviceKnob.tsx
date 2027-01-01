import { type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

import { RotaryKnob, type RotaryKnobComponent, type RotaryKnobProps } from './RotaryKnob';

type DeviceKnobProps = ClosedProps<
    Omit<RotaryKnobProps, 'size' | 'label' | 'aria-label' | 'aria-valuetext' | 'className'>
> & {
    /** `card` is a knob on a device card, with its two lines set closer. */
    size: 'panel-xs' | 'panel-sm' | 'panel' | 'panel-lg' | 'card';
    /** Shown under the knob, and the knob's accessible name. */
    name: string;
    /** The value with its unit, shown under the name and said by the knob. */
    valueText: string;
    /** Said in place of `valueText` when the printed value is rounded more coarsely than the knob steps. */
    spokenText?: string;
    /** A control that takes the printed value's place, for a value that can be typed. It takes the line's look. */
    valueControl?: ReactNode;
    /** Draws the knob. A caller passes one that adds behaviour, such as MIDI learn. */
    rotaryKnob?: RotaryKnobComponent;
};

const LINE_CLASS_NAME = 'whitespace-nowrap text-[11px]';
const PANEL_LINES = { name: 'mt-[7px] leading-[13px]', value: 'mt-0.5 leading-[13px]' } as const;
const CARD_LINES = { name: 'mt-[5px] leading-[14px]', value: 'mt-px leading-[14px]' } as const;

/**
 * A device panel's knob with its name and value under it. The knob says both to a screen reader, so the
 * printed copies are hidden from it. A value control is not a copy, and stays in reach.
 */
export const DeviceKnob = ({
    name,
    valueText,
    spokenText,
    valueControl,
    rotaryKnob: Knob = RotaryKnob,
    ...knobProps
}: DeviceKnobProps): ReactElement => {
    // Only the knob fades. The text of a dimmed or disabled knob keeps its contrast, with a quieter value.
    const valueColor = knobProps.dimmed || knobProps.disabled ? 'text-text-tertiary' : 'text-text-primary';
    const lines = knobProps.size === 'card' ? CARD_LINES : PANEL_LINES;

    return (
        <div data-slot="device-knob" className="flex flex-col items-center">
            <Knob {...knobProps} aria-label={name} aria-valuetext={spokenText ?? valueText} />
            <span aria-hidden="true" className={cn('text-text-tertiary', LINE_CLASS_NAME, lines.name)}>
                {name}
            </span>
            <span
                aria-hidden={valueControl === undefined ? true : undefined}
                className={cn('font-mono tabular-nums', valueColor, LINE_CLASS_NAME, lines.value)}
            >
                {valueControl ?? valueText}
            </span>
        </div>
    );
};
