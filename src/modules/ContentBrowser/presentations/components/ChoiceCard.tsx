import { type HTMLAttributes, type ReactElement } from 'react';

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
            // The chosen card has no border: its pixel is padding, so it keeps the idle card's size.
            selected
                ? cn('daw-recess daw-forced-on p-[9px] text-foreground', FORCED_EDGE_CLASS_NAME)
                : 'border border-border/50 bg-surface-base p-2 shadow-none',
            interactive ? 'cursor-pointer' : '',
            interactive && !selected ? 'hover:bg-surface-raised' : '',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
