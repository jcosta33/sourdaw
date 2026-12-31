import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

export const ArrangeEmptyStateShell = ({
    className,
    children,
    ...props
}: HTMLAttributes<HTMLDivElement>): ReactElement => (
    <div className={cn('mx-4 flex w-full max-w-[328px] flex-col items-center gap-4', className)} {...props}>
        {children}
    </div>
);
