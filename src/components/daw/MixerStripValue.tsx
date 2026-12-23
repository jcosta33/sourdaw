import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type MixerStripValueProps = HTMLAttributes<HTMLSpanElement> & {
    size?: 'sm' | 'md';
};

export const MixerStripValue = ({ size = 'md', className, children, ...props }: MixerStripValueProps): ReactElement => (
    <span
        className={cn(
            'mt-1 font-mono text-[11px] text-text-secondary',
            size === 'md' ? 'leading-[15px]' : 'leading-[13.5px]',
            className
        )}
        {...props}
    >
        {children}
    </span>
);
