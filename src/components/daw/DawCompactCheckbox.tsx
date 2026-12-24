import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';

type DawCompactCheckboxProps = ClosedProps<ComponentProps<'input'>>;

export const DawCompactCheckbox = ({ type = 'checkbox', ...props }: DawCompactCheckboxProps): ReactElement => (
    <input {...props} type={type} className="daw-choice-box" />
);
