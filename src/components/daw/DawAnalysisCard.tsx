import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row, Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

/** Where the card sits in the analysis grid: one column, two columns, or a full row at a short height. */
export type DawAnalysisCardSize = 'square' | 'wide' | 'full';

const SIZE_CLASS: Record<DawAnalysisCardSize, string> = {
    square: '',
    wide: 'col-span-2',
    full: 'col-span-full h-24 self-start',
};

type DawAnalysisCardProps = Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'> & {
    title: ReactNode;
    detail?: ReactNode;
    size: DawAnalysisCardSize;
    footer?: ReactNode;
};

export const DawAnalysisCard = ({
    title,
    detail,
    size,
    footer,
    children,
    ...props
}: DawAnalysisCardProps): ReactElement => (
    <Stack className={cn('min-w-0', SIZE_CLASS[size])} {...props}>
        <div className="min-h-11 shrink-0 px-1 pb-1.5">
            <h3 className="text-caption leading-tight font-medium text-text-tertiary">{title}</h3>
            {detail ? (
                <div className="mt-0.5 line-clamp-2 text-caption leading-tight text-text-tertiary">{detail}</div>
            ) : null}
        </div>
        <Row
            grow
            align="center"
            justify="center"
            className="daw-analysis-card min-h-0 overflow-hidden rounded-sm p-1.5 **:data-screen:shadow-none"
        >
            {children}
        </Row>
        {footer ? <div className="border-t border-border-soft px-2.5 py-1">{footer}</div> : null}
    </Stack>
);
