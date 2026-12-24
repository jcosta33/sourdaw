import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawCompactCheckboxProps = ComponentProps<'input'>;

export const DawCompactCheckbox = ({
    className,
    type = 'checkbox',
    ...props
}: DawCompactCheckboxProps): ReactElement => (
    <input
        type={type}
        className={cn(
            'size-3 rounded-sm focus-visible:ring-1 focus-visible:ring-ring',
            className
        )}
        {...props}
    />
);
