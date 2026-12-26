import { type HTMLAttributes, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Stack } from '#/components/layout';

type DawPluginReadoutListProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    density?: 'tight' | 'default';
};

export const DawPluginReadoutList = ({
    density = 'default',
    children,
    ...props
}: DawPluginReadoutListProps): ReactElement => (
    <Stack gap={density === 'tight' ? 1 : 2} {...props}>
        {children}
    </Stack>
);
