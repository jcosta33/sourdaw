import { type ComponentProps, type ReactElement } from 'react';

import { ChevronDown } from 'lucide-react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

/**
 * A recessed field that shows the picked value and opens whatever picks another, such as a menu or a popover.
 * It is as wide as its content unless `className` says otherwise.
 */
export const DawPickButton = ({ className, children, ...props }: ComponentProps<'button'>): ReactElement => (
    <button
        type="button"
        className={cn(
            'group/pick inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-sm pr-1.5 pl-2.5',
            'daw-recess hover:bg-accent aria-expanded:bg-accent',
            'text-xs text-foreground outline-none transition-[background-color,border-color,box-shadow,color]',
            FORCED_EDGE_CLASS_NAME,
            'focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:text-label-unavailable forced-colors:disabled:text-[GrayText]',
            className
        )}
        {...props}
    >
        <span data-slot="pick-value" className="min-w-0 truncate leading-[1.3]">
            {children}
        </span>
        <ChevronDown
            aria-hidden="true"
            className="size-4 shrink-0 text-choice-idle group-disabled/pick:text-label-unavailable forced-colors:text-inherit forced-colors:group-disabled/pick:text-[GrayText]"
        />
    </button>
);
