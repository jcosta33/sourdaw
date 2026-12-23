import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type ArrangeEmptyStateShellProps = HTMLAttributes<HTMLDivElement> & {
    active?: boolean;
};

export const ArrangeEmptyStateShell = ({
    active = false,
    className,
    children,
    ...props
}: ArrangeEmptyStateShellProps): ReactElement => (
    <div
        className={cn(
            'mx-4 flex w-full max-w-sm flex-col items-center gap-4 rounded-lg border p-7 transition-all duration-300',
            active ? 'border-2 border-lit bg-lit/5' : 'border-border-soft bg-surface-overlay',
            className
        )}
        {...props}
    >
        {children}
    </div>
);
