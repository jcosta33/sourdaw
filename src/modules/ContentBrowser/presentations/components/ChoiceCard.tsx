import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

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
            'rounded-md border border-border/50 p-2 shadow-none transition-colors',
            selected ? 'daw-recess daw-forced-on text-foreground' : 'bg-surface-base',
            interactive ? 'cursor-pointer' : '',
            interactive && !selected ? 'hover:bg-surface-raised' : '',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
