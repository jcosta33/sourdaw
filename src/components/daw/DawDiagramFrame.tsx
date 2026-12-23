import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { DawHeaderBand } from './DawHeaderBand';

type DawDiagramFrameProps = HTMLAttributes<HTMLDivElement> & {
    title?: ReactNode;
    actions?: ReactNode;
    footer?: ReactNode;
    viewportClassName?: string;
    titleClassName?: string;
    compact?: boolean;
};

export const DawDiagramFrame = ({
    title,
    actions,
    footer,
    viewportClassName,
    titleClassName,
    compact = true,
    className,
    children,
    ...props
}: DawDiagramFrameProps): ReactElement => (
    <Stack className={cn('overflow-hidden rounded-lg bg-bg-recess shadow-elevation-inset', className)} {...props}>
        {title !== undefined || actions !== undefined ? (
            <DawHeaderBand
                compact={compact}
                title={title}
                actions={actions}
                titleClassName={cn('text-muted-foreground', titleClassName)}
                className="border-b border-border-soft"
            />
        ) : null}
        <div className={cn('min-h-0 flex-1 overflow-auto p-2', viewportClassName)}>{children}</div>
        {footer ? <div className="border-t border-border-soft px-3 py-2">{footer}</div> : null}
    </Stack>
);
