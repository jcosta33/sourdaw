import { type HTMLAttributes, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

type MixerStripValueProps = ClosedProps<HTMLAttributes<HTMLSpanElement>> & {
    size?: 'sm' | 'md';
};

export const MixerStripValue = ({ size = 'md', children, ...props }: MixerStripValueProps): ReactElement => (
    <span
        {...props}
        className={cn(
            'font-mono text-[11px] text-text-secondary',
            size === 'md' ? 'leading-[14px]' : 'mt-1 leading-[13.5px]'
        )}
    >
        {children}
    </span>
);
