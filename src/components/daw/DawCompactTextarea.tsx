import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawCompactTextareaProps = ComponentProps<'textarea'> & {
    monospace?: boolean;
};

export const DawCompactTextarea = ({
    monospace = false,
    className,
    ...props
}: DawCompactTextareaProps): ReactElement => (
    <textarea
        className={cn(
            'w-full rounded-sm daw-recess border border-transparent px-2 py-1 text-xs text-foreground placeholder:text-text-tertiary resize-none outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:border-ring',
            monospace ? 'font-mono' : '',
            className
        )}
        {...props}
    />
);
