import { type HTMLAttributes, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';

type DawGridHeaderCellProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    accentColor?: string;
    /** Height in pixels. */
    height?: number;
};

export const DawGridHeaderCell = ({
    accentColor,
    height,
    children,
    ...props
}: DawGridHeaderCellProps): ReactElement => {
    const accentStyle = accentColor
        ? { borderTopWidth: 2, borderTopStyle: 'solid' as const, borderTopColor: accentColor }
        : undefined;

    return (
        <Row
            align="center"
            justify="center"
            {...props}
            className="daw-grid-header-cell truncate border-b border-border-hairline px-1 text-caption font-medium text-foreground"
            style={{ height, ...accentStyle }}
        >
            {children}
        </Row>
    );
};
