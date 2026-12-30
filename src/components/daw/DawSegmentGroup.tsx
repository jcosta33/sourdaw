import { type ReactElement } from 'react';

import { RadioGroup } from 'radix-ui';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { CHOICE_HOVER_CLASS_NAME, FOCUS_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from './rowState';

type DawSegmentOption<Value extends string> = { value: Value; label: string; disabled?: boolean };

type DawSegmentGroupProps<Value extends string> = ClosedProps<{
    /** The accessible name of the group. */
    label: string;
    options: readonly DawSegmentOption<Value>[];
    value: Value;
    onChange: (value: Value) => void;
}>;

const GROUP_CLASS_NAME = cn('flex h-[26px]', KEY_GROUP_LINE_CLASS_NAME);

const PART_CLASS_NAME = cn(
    'min-w-0 flex-1 truncate px-1 text-xs outline-none select-none focus-visible:outline-solid',
    FOCUS_ROW_CLASS_NAME
);

const IDLE_CLASS_NAME = cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME, 'cursor-pointer');

/** A part that can't be used is dim, but the chosen one is a value and keeps its bright label. */
const stateClassName = ({ chosen, disabled }: { chosen: boolean; disabled: boolean }): string => {
    if (chosen) {
        return PICK_ONE_ROW_CLASS_NAMES.selected;
    }
    if (disabled) {
        return 'text-label-unavailable';
    }
    return IDLE_CLASS_NAME;
};

/** One of a few, side by side: a radio group with one tab stop, where the arrow keys move and choose. */
export const DawSegmentGroup = <Value extends string>({
    label,
    options,
    value,
    onChange,
}: DawSegmentGroupProps<Value>): ReactElement => {
    const handleValueChange = (next: string): void => {
        const chosen = options.find((option) => option.value === next);
        if (chosen) {
            onChange(chosen.value);
        }
    };

    return (
        <RadioGroup.Root
            aria-label={label}
            value={value}
            onValueChange={handleValueChange}
            className={GROUP_CLASS_NAME}
        >
            {options.map((option) => (
                <RadioGroup.Item
                    key={option.value}
                    value={option.value}
                    disabled={option.disabled}
                    className={cn(
                        PART_CLASS_NAME,
                        stateClassName({ chosen: option.value === value, disabled: option.disabled === true })
                    )}
                >
                    {option.label}
                </RadioGroup.Item>
            ))}
        </RadioGroup.Root>
    );
};
