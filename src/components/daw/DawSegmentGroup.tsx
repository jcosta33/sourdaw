import { type AriaAttributes, type ComponentType, type ReactElement, useId } from 'react';

import { RadioGroup } from 'radix-ui';

import { type ClosedProps } from '#/components/closedProps';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { CHOICE_HOVER_CLASS_NAME, FOCUS_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from './rowState';

type DawSegmentOption<Value extends string> = {
    value: Value;
    label: string;
    icon?: ComponentType<{ className?: string; 'aria-hidden'?: AriaAttributes['aria-hidden'] }>;
    disabled?: boolean;
    /** Why the part can't be used. Shown and read out only while it is `disabled`. */
    disabledReason?: string;
};

type DawSegmentFit = 'share' | 'content';

type DawSegmentGroupProps<Value extends string> = ClosedProps<{
    /** The accessible name of the group. */
    label: string;
    /** The id of text that says more about the choice than its name does. */
    'aria-describedby'?: string;
    options: readonly DawSegmentOption<Value>[];
    value: Value;
    onChange: (value: Value) => void;
    /** `share` gives the parts equal shares of the full width; `content` makes each as wide as its label. */
    fit?: DawSegmentFit;
}>;

const GROUP_CLASS_NAME = cn('h-[26px]', KEY_GROUP_LINE_CLASS_NAME);

// Equal shares come from grid columns: as flex items, a part's padding counts towards its share, so a part
// inside a bare wrapper would come out narrower than its neighbours.
const FIT_CLASS_NAMES: Record<DawSegmentFit, { group: string; slot: string; part: string }> = {
    share: { group: 'grid grid-flow-col auto-cols-[minmax(0,1fr)]', slot: '', part: 'px-1' },
    content: { group: 'flex w-fit max-w-full', slot: 'flex-initial', part: 'px-[10px]' },
};

const PART_CLASS_NAME = cn(
    'min-w-0 truncate text-xs outline-none select-none focus-visible:outline-solid',
    FOCUS_ROW_CLASS_NAME
);

const IDLE_CLASS_NAME = cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME, 'cursor-pointer');

/** A part that can't be used is dim, but the chosen one is a value and keeps its bright label. */
const stateClassName = ({ chosen, disabled }: { chosen: boolean; disabled: boolean }): string => {
    if (chosen) {
        return PICK_ONE_ROW_CLASS_NAMES.selected;
    }
    if (disabled) {
        return 'text-label-unavailable forced-colors:text-[GrayText]';
    }
    return IDLE_CLASS_NAME;
};

type SegmentPartProps = {
    option: DawSegmentOption<string>;
    chosen: boolean;
    fit: DawSegmentFit;
};

const SegmentPart = ({ option, chosen, fit }: SegmentPartProps): ReactElement => {
    const reasonId = useId();
    const { value, label, icon: Icon, disabled = false, disabledReason } = option;
    const reason = disabled ? disabledReason : undefined;
    const fitClassNames = FIT_CLASS_NAMES[fit];

    const item = (
        <RadioGroup.Item
            value={value}
            disabled={disabled}
            aria-describedby={reason === undefined ? undefined : reasonId}
            className={cn(
                PART_CLASS_NAME,
                fitClassNames.part,
                // A disabled button may swallow the pointer, so the tooltip listens on the wrapper around it.
                reason === undefined ? fitClassNames.slot : 'pointer-events-none flex-1 rounded-[inherit]',
                Icon === undefined ? null : 'flex items-center justify-center gap-[5px]',
                stateClassName({ chosen, disabled })
            )}
        >
            {Icon === undefined ? (
                label
            ) : (
                <>
                    <Icon aria-hidden className="size-3 shrink-0" />
                    <span className="truncate">{label}</span>
                </>
            )}
        </RadioGroup.Item>
    );

    if (reason === undefined) {
        return item;
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className={cn('flex min-w-0', fitClassNames.slot)}>
                    {item}
                    <span id={reasonId} hidden>
                        {reason}
                    </span>
                </span>
            </TooltipTrigger>
            <TooltipContent>{reason}</TooltipContent>
        </Tooltip>
    );
};

/** One of a few, side by side: a radio group with one tab stop, where the arrow keys move and choose. */
export const DawSegmentGroup = <Value extends string>({
    label,
    'aria-describedby': describedBy,
    options,
    value,
    onChange,
    fit = 'share',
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
            aria-describedby={describedBy}
            value={value}
            onValueChange={handleValueChange}
            className={cn(GROUP_CLASS_NAME, FIT_CLASS_NAMES[fit].group)}
        >
            {options.map((option) => (
                <SegmentPart key={option.value} option={option} chosen={option.value === value} fit={fit} />
            ))}
        </RadioGroup.Root>
    );
};
