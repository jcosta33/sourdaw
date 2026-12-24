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
            'size-3 rounded-sm daw-inset-surface accent-[var(--color-lit)] focus-visible:ring-1 focus-visible:ring-ring',
            className
        )}
        {...props}
    />
);
