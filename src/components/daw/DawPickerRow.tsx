import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { RECESSED_SURFACE_CLASS_NAME } from './recessedSurface';
import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, SELECTED_ROW_CLASS_NAME } from './rowState';

type DawPickerRowProps = {
    heading: ReactNode;
    description?: ReactNode;
    startSlot?: ReactNode;
    endSlot?: ReactNode;
    active?: boolean;
    compact?: boolean;
    className?: string;
    href?: string;
    target?: string;
    rel?: string;
    onClick?: () => void;
    title?: string;
    role?: string;
    tabIndex?: number;
    onKeyDown?: (event: React.KeyboardEvent<HTMLElement>) => void;
};

export const DawPickerRow = ({
    heading,
    description,
    startSlot,
    endSlot,
    active = false,
    compact = true,
    className,
    href,
    target,
    rel,
    onClick,
    title,
    role,
    tabIndex,
    onKeyDown,
}: DawPickerRowProps): ReactElement => {
    const sharedClassName = cn(
        'group my-px w-full text-left transition-all',
        RECESSED_SURFACE_CLASS_NAME,
        compact ? 'px-2 py-1.5' : 'px-3 py-2',
        active ? SELECTED_ROW_CLASS_NAME : HOVER_ROW_CLASS_NAME,
        FOCUS_ROW_CLASS_NAME,
        className
    );

    const content = (
        <>
            {startSlot ? <div className="mt-0.5 shrink-0">{startSlot}</div> : null}
            <div className="min-w-0 flex-1">
                <div
                    className={cn(
                        compact ? 'text-caption font-medium' : 'text-xs font-medium',
                        'truncate text-foreground'
                    )}
                >
                    {heading}
                </div>
                {description ? (
                    <div className="text-caption mt-0.5 leading-tight text-text-tertiary">{description}</div>
                ) : null}
            </div>
            {endSlot ? <div className="shrink-0">{endSlot}</div> : null}
        </>
    );

    if (href) {
        return (
            <Row
                as="a"
                href={href}
                target={target}
                rel={rel}
                align="start"
                gap={2}
                className={sharedClassName}
                title={title}
                role={role}
                tabIndex={tabIndex}
                onKeyDown={onKeyDown}
            >
                {content}
            </Row>
        );
    }

    if (onClick) {
        return (
            <Row
                as="button"
                type="button"
                align="start"
                gap={2}
                className={sharedClassName}
                onClick={onClick}
                title={title}
                role={role}
                tabIndex={tabIndex}
            >
                {content}
            </Row>
        );
    }

    return (
        <Row
            align="start"
            gap={2}
            className={sharedClassName}
            title={title}
            role={role}
            tabIndex={tabIndex}
            onKeyDown={onKeyDown}
        >
            {content}
        </Row>
    );
};
