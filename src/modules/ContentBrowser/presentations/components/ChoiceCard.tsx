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
            'rounded-md p-2 transition-colors',
            selected
                ? 'border border-transparent bg-choice-fill daw-forced-on text-foreground'
                : 'border border-border/50 bg-surface-base shadow-none',
            interactive ? 'cursor-pointer' : '',
            interactive && !selected ? 'hover:bg-surface-raised' : '',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
