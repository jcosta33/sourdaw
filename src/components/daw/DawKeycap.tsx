import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawKeycapProps = ComponentProps<'kbd'> & {
    compact?: boolean;
};

export const DawKeycap = ({ compact = false, className, children, ...props }: DawKeycapProps): ReactElement => (
    <kbd
        className={cn(
            'inline-flex min-w-[20px] items-center justify-center rounded-sm bg-bg-recess px-1.5 font-mono text-caption text-text-tertiary shadow-elevation-inset',
            compact ? 'py-0.5' : 'py-1',
            className
        )}
        {...props}
    >
        {children}
    </kbd>
);
