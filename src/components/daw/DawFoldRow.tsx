import { type ReactElement } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

import { FOCUS_ROW_CLASS_NAME } from './rowState';

type DawFoldRowProps = ClosedProps<{
    label: string;
    /** Printed at the right end of the row, and part of its accessible name. */
    value?: string;
    expanded: boolean;
    onExpandedChange: (expanded: boolean) => void;
    /** The id of the panel the row folds, which is in the page only while expanded. */
    panelId: string;
}>;

const ROW_CLASS_NAME = cn(
    'flex h-[26px] w-full cursor-pointer items-center gap-[7px] text-left text-xs text-text-secondary hover:text-text-primary',
    FOCUS_ROW_CLASS_NAME,
    // The arrow sits at the row's left edge, so a line inside the row would cross it.
    'focus-visible:outline-offset-1'
);

export const DawFoldRow = ({ label, value, expanded, onExpandedChange, panelId }: DawFoldRowProps): ReactElement => {
    const Chevron = expanded ? ChevronDown : ChevronRight;
    const chevronMargin = expanded ? '-ml-0.5 mr-0.5' : '-ml-[3px] mr-[3px]';

    return (
        <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? panelId : undefined}
            className={ROW_CLASS_NAME}
            onClick={() => onExpandedChange(!expanded)}
        >
            <Chevron aria-hidden="true" className={cn('size-2.5 shrink-0 text-choice-idle', chevronMargin)} />
            <span className="min-w-0 truncate leading-4">{label}</span>{' '}
            {/* A zero basis gives the value only the room the label leaves, so it truncates first. */}
            {value === undefined ? null : (
                <span className="min-w-0 flex-1 truncate text-right text-[11px] leading-[14px] text-text-tertiary">
                    {value}
                </span>
            )}
        </button>
    );
};
