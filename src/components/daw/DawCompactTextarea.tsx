import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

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
            'w-full rounded-sm daw-recess px-[9px] py-[5px] text-xs text-foreground placeholder:text-text-tertiary resize-none outline-none focus-visible:ring-1 focus-visible:ring-ring',
            FORCED_EDGE_CLASS_NAME,
            monospace ? 'font-mono' : '',
            className
        )}
        {...props}
    />
);
