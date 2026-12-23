import { type HTMLAttributes, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Stack } from '#/components/layout';

type DawPluginRailProps = ClosedProps<HTMLAttributes<HTMLElement>> & {
    scrollable?: boolean;
    as?: 'aside' | 'div';
};

export const DawPluginRail = ({
    scrollable = true,
    as = 'aside',
    children,
    ...props
}: DawPluginRailProps): ReactElement => (
    <Stack as={as} gap={3} {...props} className={scrollable ? 'overflow-y-auto pr-1' : ''}>
        {children}
    </Stack>
);
