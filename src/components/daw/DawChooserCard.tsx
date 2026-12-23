import { type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { RECESSED_SURFACE_CLASS_NAME } from './recessedSurface';
import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, SELECTED_ROW_CLASS_NAME } from './rowState';

type DawChooserCardProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & {
    title: ReactNode;
    description?: ReactNode;
    startSlot?: ReactNode;
    endSlot?: ReactNode;
    badge?: ReactNode;
    active?: boolean;
    dimmed?: boolean;
    compact?: boolean;
};

export const DawChooserCard = ({
    title,
    description,
    startSlot,
    endSlot,
    badge,
    active = false,
    dimmed = false,
    compact = false,
    className,
    children,
    type = 'button',
    ...props
}: DawChooserCardProps): ReactElement => (
    <button
        type={type}
        className={cn(
            'my-px w-full text-left transition-all',
            RECESSED_SURFACE_CLASS_NAME,
            compact ? 'px-2 py-2' : 'px-3 py-3',
            active ? SELECTED_ROW_CLASS_NAME : HOVER_ROW_CLASS_NAME,
            FOCUS_ROW_CLASS_NAME,
            dimmed ? 'text-text-tertiary' : 'text-foreground',
            className
        )}
        {...props}
    >
        <Row align="start" gap={2.5}>
            {startSlot ? <div className="shrink-0">{startSlot}</div> : null}

            <div className="min-w-0 flex-1">
                <Row gap={1.5}>
                    <span className={cn('leading-tight', compact ? 'text-caption font-medium' : 'text-xs font-medium')}>
                        {title}
                    </span>
                    {badge}
                </Row>
                {description ? (
                    <div className="mt-0.5 leading-tight text-caption text-text-tertiary">{description}</div>
                ) : null}
            </div>

            {endSlot ? <div className="shrink-0">{endSlot}</div> : null}
        </Row>
        {children ? <div className="mt-1.5">{children}</div> : null}
    </button>
);
