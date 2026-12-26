import { type HTMLAttributes, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';

type DawPluginMetricStripProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    align?: 'start' | 'end';
};

export const DawPluginMetricStrip = ({
    align = 'end',
    children,
    ...props
}: DawPluginMetricStripProps): ReactElement => (
    <Row wrap gap={2} justify={align === 'end' ? 'end' : 'start'} {...props}>
        {children}
    </Row>
);
