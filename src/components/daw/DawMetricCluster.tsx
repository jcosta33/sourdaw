import { type HTMLAttributes, type ReactElement, type ReactNode, type Ref } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';

import { DawEyebrowLabel } from './DawEyebrowLabel';

type DawMetricClusterProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    label: ReactNode;
    meter?: ReactNode;
    value?: ReactNode;
    ref?: Ref<HTMLDivElement>;
};

export const DawMetricCluster = ({ label, meter, value, children, ...props }: DawMetricClusterProps): ReactElement => (
    <Row gap={1} shrink={false} {...props} className="whitespace-nowrap">
        <DawEyebrowLabel size="sm" className="text-muted-foreground">
            {label}
        </DawEyebrowLabel>
        {meter}
        {value}
        {children}
    </Row>
);
