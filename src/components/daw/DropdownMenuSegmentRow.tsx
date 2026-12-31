import { type ComponentPropsWithoutRef, type ReactElement, useId } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '#/components/ui/dropdown-menu';
import { cn } from '#/utils/Styles/cn';

import {
    SEGMENT_FIT_CLASS_NAMES,
    SEGMENT_GROUP_CLASS_NAME,
    SEGMENT_PART_CLASS_NAME,
    segmentStateClassName,
} from './segmentLook';

type SegmentRowOption<Value extends string> = {
    value: Value;
    label: string;
    disabled?: boolean;
};

type DropdownMenuSegmentRowProps<Value extends string> = ClosedProps<{
    /** The visible name of the row, which also names the group of parts. */
    label: string;
    options: readonly SegmentRowOption<Value>[];
    value: Value;
    onChange: (value: Value) => void;
    /** For a menu that has to stop the pointer from moving the focus. */
    itemPointerProps?: Pick<ComponentPropsWithoutRef<typeof DropdownMenuRadioItem>, 'onPointerMove' | 'onPointerLeave'>;
    'data-testid'?: string;
}>;

const FIT_CLASS_NAMES = SEGMENT_FIT_CLASS_NAMES.content;

// Takes back the menu entry's own height, inset and tick slot.
const PART_CLASS_NAME = cn(
    SEGMENT_PART_CLASS_NAME,
    'min-h-0 justify-center py-0 [&>span]:hidden',
    FIT_CLASS_NAMES.part,
    FIT_CLASS_NAMES.slot,
    'focus:outline-solid focus:outline-1 focus:-outline-offset-2 focus:outline-ring'
);

// The menu focuses the part under the pointer, so a focused part keeps the look of a hovered one and of a
// chosen one in place of the entry's focus fill.
const partStateClassName = ({ chosen, disabled }: { chosen: boolean; disabled: boolean }): string => {
    const look = segmentStateClassName({ chosen, disabled });

    if (chosen) {
        return cn(
            look,
            'focus:bg-choice-fill focus:text-choice data-[disabled]:text-choice',
            'forced-colors:data-[disabled]:text-[CanvasText]'
        );
    }
    if (disabled) {
        return look;
    }
    return cn(look, 'focus:bg-choice-fill-hover focus:text-choice focus-visible:text-choice');
};

/** A menu row with a name and a few choices side by side. Choosing one leaves the menu open. */
export const DropdownMenuSegmentRow = <Value extends string>({
    label,
    options,
    value,
    onChange,
    itemPointerProps,
    'data-testid': testId,
}: DropdownMenuSegmentRowProps<Value>): ReactElement => {
    const labelId = useId();

    return (
        <Row justify="between" gap={2} className="min-h-[26px] pl-[26px] pr-2" data-testid={testId}>
            <span id={labelId} className="truncate text-xs text-text-tertiary">
                {label}
            </span>
            <DropdownMenuRadioGroup
                aria-labelledby={labelId}
                value={value}
                className={cn(SEGMENT_GROUP_CLASS_NAME, FIT_CLASS_NAMES.group)}
            >
                {options.map((option) => (
                    <DropdownMenuRadioItem
                        key={option.value}
                        {...itemPointerProps}
                        value={option.value}
                        disabled={option.disabled}
                        className={cn(
                            PART_CLASS_NAME,
                            partStateClassName({
                                chosen: option.value === value,
                                disabled: option.disabled ?? false,
                            })
                        )}
                        onSelect={(event) => {
                            event.preventDefault();
                            onChange(option.value);
                        }}
                    >
                        {option.label}
                    </DropdownMenuRadioItem>
                ))}
            </DropdownMenuRadioGroup>
        </Row>
    );
};
