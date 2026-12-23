import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';

type DawCompactCheckboxProps = ClosedProps<ComponentProps<'input'>>;

export const DawCompactCheckbox = ({ type = 'checkbox', ...props }: DawCompactCheckboxProps): ReactElement => (
    <input
        {...props}
        type={type}
        className="size-3 rounded-sm daw-inset-surface accent-[var(--color-lit)] focus-visible:ring-1 focus-visible:ring-ring"
    />
);
