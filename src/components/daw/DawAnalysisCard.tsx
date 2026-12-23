import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row, Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawAnalysisCardProps = HTMLAttributes<HTMLDivElement> & {
    title: ReactNode;
    detail?: ReactNode;
    footer?: ReactNode;
    bodyClassName?: string;
};

export const DawAnalysisCard = ({
    title,
    detail,
    footer,
    className,
    bodyClassName,
    children,
    ...props
}: DawAnalysisCardProps): ReactElement => (
    <Stack className={cn('min-w-0', className)} {...props}>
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
            className={cn(
                'daw-analysis-card min-h-0 overflow-hidden rounded-sm p-1.5 **:data-screen:shadow-none',
                bodyClassName
            )}
        >
            {children}
        </Row>
        {footer ? <div className="border-t border-border-soft px-2.5 py-1">{footer}</div> : null}
    </Stack>
);
