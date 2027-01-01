import { type HTMLAttributes, type ReactElement } from 'react';

import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type ChoiceCardProps = HTMLAttributes<HTMLDivElement> & {
    selected?: boolean;
    interactive?: boolean;
};

export const ChoiceCard = ({
    selected = false,
    interactive = true,
    className,
    children,
    ...props
}: ChoiceCardProps): ReactElement => (
    <div
        className={cn(
            'rounded-md transition-colors',
            // The chosen card lies flat like a chosen row. It has no border: its pixel is padding, so it keeps the idle card's size.
            selected
                ? cn(PICK_ONE_ROW_CLASS_NAMES.selected, 'p-[9px]', FORCED_EDGE_CLASS_NAME)
                : 'border border-border/50 bg-surface-base p-2 shadow-none',
            interactive ? 'cursor-pointer' : '',
            interactive && !selected ? CHOICE_HOVER_CLASS_NAME : '',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
