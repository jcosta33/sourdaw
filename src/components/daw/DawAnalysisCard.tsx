import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row, Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

/** Where the card sits in the analysis flow: one square tile, two tiles wide, or a full row at a short height. */
export type DawAnalysisCardSize = 'square' | 'wide' | 'full';

const SIZE_CLASS: Record<DawAnalysisCardSize, string> = {
    square: 'h-38 grow basis-35',
    wide: 'h-38 grow-2 basis-72',
    full: 'h-18 basis-full',
};

/** Maximum width for fixed-display cards. Just above the widest these cards reach in the accepted 1280px-window layout (774px panel: 252.67 and 513.33), so that layout is unchanged. */
const FIXED_MAX_WIDTH_CLASS: Record<DawAnalysisCardSize, string | undefined> = {
    square: 'max-w-[253px]',
    wide: 'max-w-[514px]',
    full: undefined,
};

type DawAnalysisCardProps = Omit<HTMLAttributes<HTMLDivElement>, 'className' | 'style'> & {
    title: ReactNode;
    detail?: ReactNode;
    size: DawAnalysisCardSize;
    footer?: ReactNode;
    fixedDisplay?: boolean;
};

export const DawAnalysisCard = ({
    title,
    detail,
    size,
    footer,
    fixedDisplay,
    children,
    ...props
}: DawAnalysisCardProps): ReactElement => (
    <Stack
        className={cn('min-w-0', SIZE_CLASS[size], fixedDisplay ? FIXED_MAX_WIDTH_CLASS[size] : undefined)}
        data-slot="analysis-card"
        {...props}
    >
        <div className="h-7.5 shrink-0 px-1">
            <h3 className="text-caption leading-tight font-medium text-text-tertiary">{title}</h3>
            {detail ? (
                <div
                    className="mt-0.5 truncate text-caption leading-tight text-text-tertiary"
                    title={typeof detail === 'string' ? detail : undefined}
                >
                    {detail}
                </div>
            ) : null}
        </div>
        <Row
            grow
            align="center"
            justify="center"
            className="daw-analysis-card min-h-0 overflow-hidden rounded-sm px-1.5 pt-1 pb-1.5 **:data-screen:shadow-none"
        >
            {children}
        </Row>
        {footer ? <div className="border-t border-border-soft px-2.5 py-1">{footer}</div> : null}
    </Stack>
);
