import { type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

import { knobFineDecimals, resolveKnobSteps } from './knobMath';
import { RotaryKnob, type RotaryKnobComponent, type RotaryKnobProps } from './RotaryKnob';

type DeviceKnobReadoutProps =
    | {
          /** The value with its unit, shown under the name and said by the knob. */
          valueText: string;
          /** Said in place of `valueText` when the printed value is rounded more coarsely than the knob steps. */
          spokenText?: string;
          formatValue?: never;
      }
    | {
          /** Formats the knob value with its fine-step decimal budget for both display and `aria-valuetext`. */
          formatValue: (value: number, fineDecimals: number) => string;
          valueText?: never;
          spokenText?: never;
      };

type DeviceKnobProps = ClosedProps<
    Omit<RotaryKnobProps, 'size' | 'label' | 'aria-label' | 'aria-valuetext' | 'className'>
> & {
    /** `card` is a knob on a device card, with its two lines set closer. */
    size: 'panel-xs' | 'panel-sm' | 'panel' | 'panel-lg' | 'card';
    /** Shown under the knob, and the knob's accessible name. */
    name: string;
    /** A control that takes the printed value's place, for a value that can be typed. It takes the line's look. */
    valueControl?: ReactNode;
    /** Draws the knob. A caller passes one that adds behaviour, such as MIDI learn. */
    rotaryKnob?: RotaryKnobComponent;
} & DeviceKnobReadoutProps;

const LINE_CLASS_NAME = 'whitespace-nowrap text-[11px]';
const PANEL_LINES = { name: 'mt-[7px] leading-[13px]', value: 'mt-0.5 leading-[13px]' } as const;
const CARD_LINES = { name: 'mt-[5px] leading-[14px]', value: 'mt-px leading-[14px]' } as const;

function estimateReservedWidthCh(
    formatValue: (value: number, fineDecimals: number) => string,
    {
        value,
        min = 0,
        max = 100,
        fineStep,
        fineDecimals,
    }: { value: number; min?: number; max?: number; fineStep: number; fineDecimals: number }
): number {
    const samples = [value, min, max];
    if (Number.isFinite(fineStep) && fineStep > 0 && max > min) {
        for (const candidate of [min + fineStep, max - fineStep, value + fineStep, value - fineStep]) {
            const clamped = Math.max(min, Math.min(max, Number(candidate.toPrecision(12))));
            samples.push(clamped);
        }
    }
    let maxCh = 0;
    for (const sample of samples) {
        maxCh = Math.max(maxCh, formatValue(sample, fineDecimals).length);
    }
    return maxCh;
}

function resolveDeviceKnobReadout({
    valueText,
    spokenText,
    formatValue,
    hasValueControl,
    value,
    min,
    max,
    step,
    fineStep: fineStepProp,
}: {
    valueText?: string;
    spokenText?: string;
    formatValue?: (value: number, fineDecimals: number) => string;
    hasValueControl: boolean;
    value: number;
    min?: number;
    max?: number;
    step?: number;
    fineStep?: number;
}): {
    displayedText: string;
    ariaValueText: string;
    valueStyle: { minWidth: string } | undefined;
} {
    if (formatValue === undefined) {
        const displayedText = valueText ?? '';
        return {
            displayedText,
            ariaValueText: spokenText ?? displayedText,
            valueStyle: undefined,
        };
    }

    const { fineStep } = resolveKnobSteps({ min, max, step, fineStep: fineStepProp });
    const fineDecimals = knobFineDecimals(fineStep);
    const displayedText = formatValue(value, fineDecimals);
    let valueStyle: { minWidth: string } | undefined;
    if (!hasValueControl) {
        valueStyle = {
            minWidth: `${estimateReservedWidthCh(formatValue, { value, min, max, fineStep, fineDecimals })}ch`,
        };
    }

    return {
        displayedText,
        ariaValueText: displayedText,
        valueStyle,
    };
}

/**
 * A device panel's knob with its name and value under it. The knob says both to a screen reader, so the
 * printed copies are hidden from it. A value control is not a copy, and stays in reach.
 */
export const DeviceKnob = ({
    name,
    valueText,
    spokenText,
    formatValue,
    valueControl,
    rotaryKnob: Knob = RotaryKnob,
    ...knobProps
}: DeviceKnobProps): ReactElement => {
    // Only the knob fades. The text of a dimmed or disabled knob keeps its contrast, with a quieter value.
    const valueColor = knobProps.dimmed || knobProps.disabled ? 'text-text-tertiary' : 'text-text-primary';
    const lines = knobProps.size === 'card' ? CARD_LINES : PANEL_LINES;
    const { displayedText, ariaValueText, valueStyle } = resolveDeviceKnobReadout({
        valueText,
        spokenText,
        formatValue,
        hasValueControl: valueControl !== undefined,
        value: knobProps.value,
        min: knobProps.min,
        max: knobProps.max,
        step: knobProps.step,
        fineStep: knobProps.fineStep,
    });

    return (
        <div data-slot="device-knob" className="flex flex-col items-center">
            <Knob {...knobProps} aria-label={name} aria-valuetext={ariaValueText} />
            <span aria-hidden="true" className={cn('text-text-tertiary', LINE_CLASS_NAME, lines.name)}>
                {name}
            </span>
            <span
                aria-hidden={valueControl === undefined ? true : undefined}
                style={valueStyle}
                className={cn('text-center font-mono tabular-nums', valueColor, LINE_CLASS_NAME, lines.value)}
            >
                {valueControl ?? displayedText}
            </span>
        </div>
    );
};
