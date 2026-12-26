import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawEyebrowLabelProps = ComponentProps<'span'> & {
    size?: 'xs' | 'sm';
};

export const DawEyebrowLabel = ({ size = 'xs', className, children, ...props }: DawEyebrowLabelProps): ReactElement => (
    <span
        className={cn('font-medium text-text-tertiary', size === 'sm' ? 'text-xs' : 'text-caption', className)}
        {...props}
    >
        {children}
    </span>
);
