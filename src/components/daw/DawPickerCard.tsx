import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row, Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { RECESSED_SURFACE_CLASS_NAME } from './recessedSurface';
import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME } from './rowState';

type DawPickerCardProps = HTMLAttributes<HTMLDivElement> & {
    media?: ReactNode;
    heading: ReactNode;
    description?: ReactNode;
    meta?: ReactNode;
    action?: ReactNode;
    bodyClassName?: string;
};

export const DawPickerCard = ({
    media,
    heading,
    description,
    meta,
    action,
    className,
    bodyClassName,
    children,
    ...props
}: DawPickerCardProps): ReactElement => (
    <div
        className={cn(
            'group overflow-hidden transition-all duration-200',
            RECESSED_SURFACE_CLASS_NAME,
            HOVER_ROW_CLASS_NAME,
            FOCUS_ROW_CLASS_NAME,
            className
        )}
        {...props}
    >
        {media ? <div className="border-b border-border-soft bg-bg-well">{media}</div> : null}
        <Stack gap={1.5} className={cn('p-2', bodyClassName)}>
            <Row justify="between" gap={2}>
                <div className="min-w-0 text-xs font-medium leading-none text-text-name group-hover:text-text-primary">
                    {heading}
                </div>
                {action ? <div className="shrink-0">{action}</div> : null}
            </Row>
            {meta ? <div>{meta}</div> : null}
            {description ? <div className="text-caption leading-tight text-text-tertiary">{description}</div> : null}
            {children}
        </Stack>
    </div>
);
