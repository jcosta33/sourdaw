import { type ComponentProps, type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { SLOT_BOX_CLASS_NAME, SLOT_LABEL_CLASS_NAME, SLOT_LEAD_CLASS_NAME } from './slotLook';

/** `slot` is the size of a field in a row of 26px controls; `inlineLabel` is a short quiet word before the value. */
type DawPickButtonProps = ComponentProps<'button'> &
    ({ size?: 'default'; inlineLabel?: never } | { size: 'slot'; inlineLabel?: string });

// No gap of its own, so a value may run up to the arrow; the label brings the space after it.
const SLOT_CLASS_NAME = cn(SLOT_BOX_CLASS_NAME, SLOT_LEAD_CLASS_NAME, 'gap-0 pr-1.5 disabled:pr-1');

/**
 * A recessed field that shows the picked value and opens whatever picks another, such as a menu or a popover.
 * It is as wide as its content unless `className` says otherwise.
 */
export const DawPickButton = ({
    size = 'default',
    inlineLabel,
    className,
    children,
    ...props
}: DawPickButtonProps): ReactElement => {
    const isSlot = size === 'slot';
    const hasInlineLabel = inlineLabel !== undefined;

    let valueLayoutClassName = cn('leading-[1.3]', isSlot && 'flex-1 text-left');
    if (hasInlineLabel) {
        valueLayoutClassName = 'order-first text-left leading-4';
    }
    const value = (
        <span data-slot="pick-value" className={cn('min-w-0 truncate', valueLayoutClassName)}>
            {children}
        </span>
    );

    let content = value;
    if (hasInlineLabel) {
        // The value is placed first, so a label that does not fit whole beside it wraps onto the clipped second line.
        content = (
            <span className="flex h-4 min-w-0 flex-1 flex-row-reverse flex-wrap justify-end overflow-hidden">
                <span
                    data-slot="pick-label"
                    className={cn(
                        SLOT_LABEL_CLASS_NAME,
                        'leading-4 group-disabled/pick:text-label-unavailable forced-colors:group-disabled/pick:text-[GrayText]'
                    )}
                >
                    {inlineLabel}
                </span>
                {value}
            </span>
        );
    }

    return (
        <button
            type="button"
            className={cn(
                'group/pick inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-sm pr-1.5 pl-2.5',
                'daw-recess hover:bg-accent aria-expanded:bg-accent',
                'text-xs text-foreground outline-none transition-[background-color,border-color,box-shadow,color]',
                FORCED_EDGE_CLASS_NAME,
                'focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:text-label-unavailable forced-colors:disabled:text-[GrayText]',
                isSlot && SLOT_CLASS_NAME,
                className
            )}
            {...props}
        >
            {content}
            <ChevronDown
                aria-hidden="true"
                className={cn(
                    'size-4 shrink-0 text-choice-idle group-disabled/pick:text-label-unavailable forced-colors:text-inherit forced-colors:group-disabled/pick:text-[GrayText]',
                    // A disabled slot key opens nothing, and its value takes the arrow's room.
                    isSlot && 'size-2.5 group-disabled/pick:hidden'
                )}
            />
        </button>
    );
};
