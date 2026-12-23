import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { RECESSED_SURFACE_CLASS_NAME } from './recessedSurface';
import { FOCUS_ROW_CLASS_NAME, HOVER_ROW_CLASS_NAME, SELECTED_ROW_CLASS_NAME } from './rowState';

type DawUtilityListRowProps = {
    title: ReactNode;
    subtitle?: ReactNode;
    startSlot?: ReactNode;
    endSlot?: ReactNode;
    onPress?: () => void;
    active?: boolean;
    dimmed?: boolean;
    titleClassName?: string;
    subtitleClassName?: string;
    className?: string;
};

export const DawUtilityListRow = ({
    title,
    subtitle,
    startSlot,
    endSlot,
    onPress,
    active = false,
    dimmed = false,
    className,
    titleClassName,
    subtitleClassName,
}: DawUtilityListRowProps): ReactElement => {
    const content = (
        <>
            {startSlot ? <div className="shrink-0">{startSlot}</div> : null}
            <div className="min-w-0 flex-1">
                <div
                    className={cn('truncate text-caption text-foreground', active ? 'font-medium' : '', titleClassName)}
                >
                    {title}
                </div>
                {subtitle ? (
                    <div className={cn('text-caption text-text-tertiary', subtitleClassName)}>{subtitle}</div>
                ) : null}
            </div>
            {endSlot ? <div className="shrink-0">{endSlot}</div> : null}
        </>
    );

    const sharedClassName = cn(
        'mx-1 my-px w-[calc(100%-0.5rem)] px-2 py-1.5 text-left transition-colors',
        RECESSED_SURFACE_CLASS_NAME,
        onPress && !active ? HOVER_ROW_CLASS_NAME : '',
        active ? SELECTED_ROW_CLASS_NAME : '',
        FOCUS_ROW_CLASS_NAME,
        dimmed ? 'opacity-40' : '',
        className
    );

    if (onPress) {
        return (
            <Row as="button" type="button" gap={2} className={sharedClassName} onClick={onPress}>
                {content}
            </Row>
        );
    }

    return (
        <Row gap={2} className={sharedClassName}>
            {content}
        </Row>
    );
};
